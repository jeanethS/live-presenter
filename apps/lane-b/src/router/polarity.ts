import type { Manifest } from "@live-presenter/contracts";
import { normalizeTranscript } from "./lexical.js";

/**
 * Deterministic polarity check for the semantic lane (`R-RT-06`). It works on
 * clauses, so a harmless "no" elsewhere in the sentence does not silence an
 * intent: «no hay problema, veamos los números» stays routable while «aún no
 * veamos los números» does not. Irony and negation without these cues are left
 * to the model.
 */
export interface PolarityAssessment {
  /** The speaker only negates or postpones navigation, so nothing may be suggested. */
  readonly hold: boolean;
  /** Nodes named in a negated clause and in no affirmative one. */
  readonly negatedNodeIds: ReadonlySet<string>;
}

type Phrase = readonly string[];

const phrases = (...entries: readonly string[]): readonly Phrase[] =>
  entries.map((entry) => entry.split(" "));

/** How many tokens after a cue the negated verb or topic may appear. */
const CUE_WINDOW = 4;
/** How many tokens after a verb a postponement such as "luego" may appear mid-clause. */
const POSTPONE_WINDOW = 4;
const MIN_TOPIC_TOKEN_LENGTH = 4;

/** Contain a negation word but do not negate what follows. */
const NON_NEGATING_IDIOMS = phrases(
  "por que no",
  "why don t",
  "why not",
  "no solo",
  "not only",
  "no olvidemos",
  "no olviden",
  "don t forget",
  "no hay problema",
  "no se preocupen",
  "no problem",
  "no worries",
  "si no hay",
  "if there are no",
  "sin embargo",
  "sin duda",
  "sin mas",
  "no obstante",
  "without further ado"
);

/** "Not yet" cues cover the whole clause: «los números todavía no». */
const NOT_YET_CUES = phrases("aun no", "todavia no", "not yet");

/** Reject a following topic even without a verb: «lejos de», «a diferencia de». */
const CONTRAST_CUES = phrases(
  "lejos de",
  "a diferencia de",
  "en vez de",
  "en lugar de",
  "antes de",
  "far from",
  "instead of",
  "rather than",
  "unlike",
  "evitemos",
  "evitar",
  "avoid"
);

/** Negate a following navigation verb, but not a bare topic: «no hay métricas» is a statement. */
const NEGATION_CUES = phrases(
  "no",
  "nunca",
  "tampoco",
  "jamas",
  "ni",
  "sin",
  "not",
  "never",
  "neither",
  "nor",
  "without",
  "dont",
  "cannot",
  "don t",
  "won t",
  "can t",
  "shouldn t"
);

const POSTPONEMENTS = phrases("despues", "luego", "mas adelante", "mas tarde", "later", "not now");

const NAVIGATION_VERBS = new Set(
  (
    "ver vemos veamos veremos vamos vayamos ir mostrar mostremos mostrare ensenar ensenemos " +
    "pasar pasemos pasamos hablar hablemos hablamos hablaremos hablare saltar saltemos " +
    "avanzar avancemos abrir abramos abrimos mirar miremos miramos revisar revisemos revisamos " +
    "explicar expliquemos entrar entremos entramos tocar toquemos seguir sigamos " +
    "continuar continuemos volver volvamos discutir discutamos analizar analicemos " +
    "presentar presentemos comentar comentemos " +
    "see show look go going move jump open talk discuss cover review present switch continue"
  ).split(" ")
);

function matchesAt(tokens: readonly string[], phrase: Phrase, start: number): boolean {
  return phrase.every((token, offset) => tokens[start + offset] === token);
}

function isExactly(tokens: readonly string[], phrase: Phrase): boolean {
  return tokens.length === phrase.length && matchesAt(tokens, phrase, 0);
}

function removeIdioms(tokens: readonly string[]): string[] {
  const kept: string[] = [];
  let index = 0;
  while (index < tokens.length) {
    const idiom = NON_NEGATING_IDIOMS.find((phrase) => matchesAt(tokens, phrase, index));
    if (idiom !== undefined) {
      index += idiom.length;
      continue;
    }
    kept.push(tokens[index] ?? "");
    index += 1;
  }
  return kept;
}

interface Clause {
  readonly tokens: readonly string[];
  /** Follows «sino», which introduces the wanted alternative. */
  readonly isAlternative: boolean;
}

function splitClauses(transcript: string): Clause[] {
  const clauses: Clause[] = [];
  for (const chunk of transcript.split(/[.,;:!?¡¿…\n]+/)) {
    let tokens: string[] = [];
    let isAlternative = false;
    const push = (): void => {
      const previous = clauses.at(-1);
      if (previous !== undefined && POSTPONEMENTS.some((phrase) => isExactly(tokens, phrase))) {
        // «veamos los números… más adelante»: the pause does not change the meaning.
        clauses[clauses.length - 1] = { ...previous, tokens: [...previous.tokens, ...tokens] };
      } else if (tokens.length > 0) {
        clauses.push({ tokens: removeIdioms(tokens), isAlternative });
      }
      tokens = [];
    };
    for (const token of normalizeTranscript(chunk).split(" ")) {
      if (token === "pero" || token === "but" || token === "sino") {
        push();
        isAlternative = token === "sino";
      } else if (token.length > 0) {
        tokens.push(token);
      }
    }
    push();
  }
  return clauses;
}

function isNegated(tokens: readonly string[], isTopic: (token: string) => boolean): boolean {
  const isVerb = (token: string): boolean => NAVIGATION_VERBS.has(token);
  const isTarget = (token: string): boolean => isVerb(token) || isTopic(token);

  for (let index = 0; index < tokens.length; index += 1) {
    const reachAfter = (cue: Phrase): readonly string[] =>
      tokens.slice(index + cue.length, index + cue.length + CUE_WINDOW);
    if (NOT_YET_CUES.some((cue) => matchesAt(tokens, cue, index)) && tokens.some(isTarget)) {
      return true;
    }
    if (
      CONTRAST_CUES.some((cue) => matchesAt(tokens, cue, index) && reachAfter(cue).some(isTarget)) ||
      NEGATION_CUES.some((cue) => matchesAt(tokens, cue, index) && reachAfter(cue).some(isVerb))
    ) {
      return true;
    }
    for (const phrase of POSTPONEMENTS) {
      if (!matchesAt(tokens, phrase, index)) {
        continue;
      }
      const endsClause = index + phrase.length === tokens.length;
      const before = tokens.slice(endsClause ? 0 : Math.max(0, index - POSTPONE_WINDOW), index);
      if (before.some(isVerb)) {
        return true;
      }
    }
  }
  return false;
}

function collectNodeTopics(manifest: Manifest): Map<string, ReadonlySet<string>> {
  const topics = new Map<string, ReadonlySet<string>>();
  for (const node of manifest.nodes) {
    const sources = [
      node.title,
      ...node.trigger_phrases,
      ...manifest.meta.voice_triggers
        .filter((trigger) => trigger.target_id === node.topic_id)
        .map((trigger) => trigger.phrase)
    ];
    const tokens = sources
      .flatMap((source) => normalizeTranscript(source).split(" "))
      .filter((token) => token.length >= MIN_TOPIC_TOKEN_LENGTH && !NAVIGATION_VERBS.has(token));
    topics.set(node.topic_id, new Set(tokens));
  }
  return topics;
}

/** Builds the check once per manifest; the returned function runs per utterance. */
export function createPolarityFilter(
  manifest: Manifest
): (transcript: string) => PolarityAssessment {
  const topics = collectNodeTopics(manifest);
  const allTopics = new Set([...topics.values()].flatMap((tokens) => [...tokens]));
  const nodesIn = (tokens: readonly string[]): string[] =>
    [...topics].filter(([, words]) => tokens.some((token) => words.has(token))).map(([id]) => id);

  return (transcript) => {
    const negated = new Set<string>();
    const affirmed = new Set<string>();
    let hasNegatedClause = false;
    let hasAffirmativeClause = false;
    for (const { tokens, isAlternative } of splitClauses(transcript)) {
      if (isNegated(tokens, (token) => allTopics.has(token))) {
        hasNegatedClause = true;
        nodesIn(tokens).forEach((id) => negated.add(id));
      } else if (isAlternative || tokens.some((token) => NAVIGATION_VERBS.has(token))) {
        hasAffirmativeClause = true;
        nodesIn(tokens).forEach((id) => affirmed.add(id));
      }
    }
    return {
      hold: hasNegatedClause && !hasAffirmativeClause,
      negatedNodeIds: new Set([...negated].filter((id) => !affirmed.has(id)))
    };
  };
}
