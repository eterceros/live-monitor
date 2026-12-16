// How far this browser's clock is ahead of the board's, from the `sentAt` the
// board stamps on what it broadcasts. Measured as each message arrives: read
// later, its age would pass for a difference between the clocks.

let skew = null;

/** `data`: the raw text of a message; `receivedAt`: this clock, on arrival. */
export function noteBoardTime(data, receivedAt) {
  const sent = Date.parse(/"sentAt":"([^"\\]+)"/.exec(data)?.[1]);
  if (Number.isFinite(sent)) skew = receivedAt - sent;
}

/** `null` while the board has sent no time (an older one never does). */
export const boardSkew = () => skew;

/** Tests only. */
export function resetBoardClock() { skew = null; }
