export const icons = {
  undo: "M9 5 3 11l6 6M4 11h10a6 6 0 0 1 6 6v2",
  pin: "m14 3 7 7-4 1-4 5-5-5 5-4zM8 11l-2 2 5 5 2-2M8 16l-5 5",
  screen: "M3 4h18v13H3zM12 17v4m-4 0h8",
  grid: "M3 3h7v7H3zM14 3h7v7h-7zM3 14h7v7H3zM14 14h7v7h-7z",
  map: "M2 5h6v6H2zM16 13h6v6h-6zM8 8h4v8h4",
  sound: "M3 10v4M7.5 6v12M12 3v18M16.5 8v8M21 10v4",
  mic: "M9 6a3 3 0 0 1 6 0v6a3 3 0 0 1-6 0zM5 11a7 7 0 0 0 14 0M12 18v3",
  cards: "M3 4h18v13H9l-6 4zM8 9h8m-8 4h4",
  text: "M4 5h16M4 12h12M4 19h8",
  cue: "M3 4l9 8-9 8M12 4l9 8-9 8",
  check: "M4 12l5 5L20 6",
  close: "M5 5l14 14M5 19 19 5",
  sliders: "M3 7h4m4 0h10M3 17h10m4 0h4M7 4h4v6H7zM13 14h4v6h-4z"
};

export function Icon({ name }: { name: keyof typeof icons }) {
  return (
    <svg className="icon" aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor"
      strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
      <path d={icons[name]} />
    </svg>
  );
}
