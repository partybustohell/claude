// Keyframes for the 30 s reference pass, following the film's timing.
// Yaw: 0 looks along the route, positive is left. Pitch: negative looks down.
// The player starts at yaw -14, pitch -65 (looking down at the planted axe).
//
// The look keys were read off the film a quarter second at a time: pitch from
// the height of the horizon where it shows and from how far the head has
// tipped over the boots where it does not, yaw from where the trodden line
// enters and leaves the frame (and, looking up, from where the outcrop sits).
// Keys are dense where the head moves and sparse where it rests, so each turn
// keeps the film's shape: a quick start, a slower settle, the odd half-pause.
export const referenceScript = {
  name: 'reference',
  duration: 30,
  look: [
    // 0-1 s: over the planted axe; the head settles a little lower as the view opens.
    [0.0, -14, -65], [0.3, -14, -65.3], [0.85, -14, -65], [1.05, -13, -62.5],
    // 1-3.5 s: the head comes up along the track first, then swings left across the valley.
    [1.25, -11, -55], [1.5, -4.5, -43.5], [1.75, 4.5, -34], [2.0, 12.5, -28], [2.25, 20.5, -24],
    [2.5, 31, -20], [2.75, 42.5, -17], [3.0, 53, -14.5], [3.25, 60, -13.5], [3.5, 63, -14.2],
    // 3.5-5.25 s: a short hold, then quickly back to the track, dropping onto the foot of the bank.
    [3.75, 62, -16.2], [4.0, 57, -18], [4.25, 47.5, -19.5], [4.5, 32.5, -21.5], [4.75, 16.5, -24.5],
    [5.0, 3.5, -28], [5.25, -3, -30],
    // 5.25-7 s: up the track; the eye climbs the bank to its top edge and rests there.
    [5.5, -4, -29], [5.75, -3.3, -26], [6.0, -2.8, -22.5], [6.25, -3.5, -21], [6.5, -7, -20],
    [6.75, -10, -20.5],
    // 7-9 s: right, to the rock, and down to where the axe goes in.
    [7.0, -15, -23], [7.25, -21.5, -25.5], [7.5, -28, -27.5], [7.75, -32, -29.5], [8.0, -34.5, -32],
    [8.25, -36, -35.5], [8.5, -36.5, -40], [8.75, -36, -45], [9.0, -33.5, -50.5],
    // 9-13 s: back over the boots; small drifts while stepping up the bank.
    [9.25, -28, -57.5], [9.5, -18.5, -64.5], [9.75, -9.5, -68.5], [10.0, -6.5, -70], [10.25, -4, -70],
    [10.5, -1, -69], [11.0, -1.5, -65], [11.5, -6, -64], [12.0, -7.5, -66], [12.5, -9.5, -67],
    [12.75, -9.5, -67.5], [13.0, -8, -68.5],
    // 13-15.5 s: the head rises in two pushes, glancing right at the axe on the way.
    [13.25, -10, -62], [13.5, -11, -55], [13.75, -15, -48], [14.0, -14.5, -42], [14.25, -17.5, -34.5],
    [14.5, -13.5, -32], [14.75, -11, -24], [15.0, -9, -18.5], [15.25, -7, -15.5], [15.5, -5, -14.2],
    // 15.5-17 s: along the crest, with a dip toward the track.
    [15.75, -4, -14], [16.0, -3, -15], [16.25, -3.2, -17], [16.5, -3.5, -20], [16.75, -4, -22.8],
    [17.0, -4.5, -22.6],
    // 17-19.2 s: up and right to the dark summit; held.
    [17.25, -5.5, -19], [17.5, -8, -11.5], [17.75, -11, -3.5], [18.0, -14.5, 2.5], [18.25, -16.8, 5.8],
    [18.5, -18, 6.8], [18.85, -18.6, 7], [19.2, -18.5, 6.8],
    // 19.2-21.25 s: down onto the track again, coming back across it.
    [19.5, -17.3, 6.2], [19.75, -15, 3.2], [20.0, -11, -4.5], [20.25, -6.5, -13.5], [20.5, -3, -24],
    [20.75, 0.5, -34], [21.0, 2.5, -41], [21.25, 4, -43.5],
    // 21.25-24 s: up and left in one sweep to the pyramid; held.
    [21.5, 5.5, -39.5], [21.75, 8.5, -30.5], [22.0, 16, -20], [22.25, 24.5, -12], [22.5, 30.5, -5.2],
    [22.75, 33.6, -0.6], [23.0, 34, 1.5], [23.25, 34, 3.4], [23.5, 34, 4], [24.0, 34, 3],
    // 24-26 s: check the track.
    [24.25, 33.7, 0], [24.5, 32.3, -6.3], [24.75, 29, -14], [25.0, 18.5, -24.5], [25.25, 11, -34.5],
    [25.5, 6.5, -42], [25.75, 4.5, -46], [26.0, 4, -46.8],
    // 26-30 s: up along the crest to the outcrop; the rise slows, then the last few degrees.
    [26.25, 4, -44.3], [26.5, 4.5, -39.5], [26.75, 5.5, -32], [27.0, 7.5, -23.5], [27.25, 9.5, -16.6],
    [27.5, 11, -12], [27.75, 11.8, -9.9], [28.0, 12, -8.5], [28.25, 11.9, -6.9], [28.5, 11.6, -4.5],
    [28.75, 11.2, -2.6], [29.0, 10.8, 0.5], [29.25, 10.4, 1.8], [29.5, 10, 2.9], [30.0, 9.5, 3.2],
  ],
  move: [[0.35, 30, 1, 0]],
  // Axe button holds. Planted at the start and lifted once the first step has passed it; a touch at
  // the foot of the bank; three plants up the bank, each held while the body walks past it; then one
  // with each look down at the track along the crest.
  axe: [[0, 1.1], [5.75, 6.5], [8.0, 10.4], [10.82, 13.15], [13.33, 14.4], [16.3, 17.1], [20.6, 21.5], [25.0, 26.0]],
};
