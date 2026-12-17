// How much of a step or a title the page keeps on one line (#463). The counts are characters, not
// pixels: only the browser knows how wide a line is, so the page's style cuts each line to its
// width with an ellipsis (a Chinese character is twice as wide as a Latin one). `LINE_ROOM` is a
// generous cap so a step that holds a whole work log does not fill the page twice; `LABEL_ROOM`
// keeps a button from being as long as the step it ticks.
export const LINE_ROOM = 400
export const LABEL_ROOM = 36
// The board page's list sends each item's notes as one line of this many characters; the whole notes load when
// the item opens (#2143).
export const LIST_ROOM = 160
// A reason for Deny on an approval card is at most this long. Nothing is cut from it: a longer one is refused whole,
// by the page and the server alike (#2496). Here, in a module with no imports, so the page script can read it as it is built.
export const REASON_MAX = 2_000

// The text on one line: every run of spaces, tabs and line breaks (a pasted step can hold
// CRLF) is one space, and what does not fit in `room` characters is replaced by `…`. It counts
// code points, so a Chinese character outside the first plane is never cut in half. Only the
// copy shown is changed; the record keeps the step as it was written.
// Only the start of a long text is read (#2143): a task's notes can be hundreds of kilobytes, and its
// line needs `room` characters. A start of room × 8 + 64 code units holds them, unless it is mostly
// spaces; then the whole text is read, as before.
export const clipLine = (text: string, room: number): { line: string } => {
  const start = text.length > room * 8 + 64 ? text.slice(0, room * 8 + 64) : text
  const head = Array.from(start.replace(/\s+/g, ' ').trim())
  if (start !== text && head.length <= room) return clipLine(text.replace(/\s+/g, ' '), room)

  return { line: head.length > room ? `${head.slice(0, Math.max(1, room - 1)).join('').trimEnd()}…` : head.join('') }
}
