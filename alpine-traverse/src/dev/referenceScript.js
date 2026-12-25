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
//
// Those readings were then fitted by least squares to the film's image velocity
// (how fast the picture crosses the frame, measured 60 times a second), holding
// the look at the eight comparison times. Where the head moves, the keys follow
// the film's rate; where it rests, they stay within a degree of the readings.
export const referenceScript = {
  name: 'reference',
  duration: 30,
  look: [
    // 0-1 s: over the planted axe; the head dips a few degrees as the first step starts.
    [0, -14, -65], [0.15, -13.94, -64.92], [0.3, -13.81, -65.73], [0.45, -13.93, -66.94],
    [0.6, -14.12, -69.02], [0.75, -14.05, -69.8], [0.9, -13.65, -67.09], [1.05, -13.71, -62.94],
    // 1-3.5 s: the head comes up along the track first, then swings left across the valley.
    [1.25, -11.08, -54.99], [1.5, -3.99, -43.02], [1.75, 4.73, -33.7], [2, 12.26, -28.01],
    [2.25, 20.32, -24.56], [2.5, 31.02, -20.5], [2.75, 42.43, -16.41], [3, 52.99, -14.3],
    [3.25, 60.32, -13.19], [3.5, 63.01, -14.21],
    // 3.5-5.25 s: a short hold, then back to the track, dropping onto the foot of the bank.
    [3.75, 61.75, -16.72], [4, 56.7, -18.36], [4.25, 47.34, -19.07], [4.5, 34.02, -20.55],
    [4.75, 20.39, -24.32], [5, 9.21, -29.01], [5.25, 3.1, -31.22],
    // 5.25-7 s: up the track; the eye climbs the bank to its top edge and rests there.
    [5.5, 0.93, -28.94], [5.75, 0.5, -23.96], [6, 0.02, -18.57], [6.25, -1.36, -15.95],
    [6.5, -3.11, -14.74], [6.75, -6.02, -15.52],
    // 7-9 s: right, to the rock, and down to where the axe goes in.
    [7, -11.69, -17.4], [7.25, -19.88, -20.67], [7.5, -27.62, -24.4], [7.75, -32.49, -27.5],
    [8, -33.51, -30.8], [8.25, -35.46, -33.91], [8.5, -36.46, -38.38], [8.75, -36.34, -43.81],
    [9, -34.37, -51.23],
    // 9-13 s: back over the boots; the look drifts left, then right, while stepping up the bank.
    [9.25, -30.09, -60.2], [9.5, -21.93, -64.62], [9.75, -13.61, -66.81], [10, -6.51, -69.93],
    [10.25, -2.77, -70.28], [10.5, 0.26, -69.3], [11, 3.4, -64.74], [11.5, -3.36, -64.2],
    [12, -10.5, -66.41], [12.5, -15.84, -66.45], [12.75, -16.53, -67.32], [13, -14.74, -67.95],
    // 13-15.5 s: the head rises in one push, fastest near 13.4 s, easing left as it comes up.
    [13.25, -12.44, -63.77], [13.5, -13.48, -57.67], [13.75, -16.24, -48.31], [14, -18.22, -42.77],
    [14.25, -18.64, -37.78], [14.5, -16.87, -32.43], [14.75, -12.65, -25.09], [15, -9, -18.5],
    [15.25, -6.42, -15.34], [15.5, -4.96, -13.99],
    // 15.5-17 s: along the crest, with a dip toward the track.
    [15.75, -3.87, -13.71], [16, -3.41, -14.99], [16.25, -3.15, -17.46], [16.5, -3.48, -20.33],
    [16.75, -3.91, -22.52], [17, -4.38, -22.23],
    // 17-19.2 s: up and right to the dark summit; held.
    [17.25, -5.71, -18.73], [17.5, -8, -11.93], [17.75, -11.23, -3.82], [18, -14.27, 2.73],
    [18.25, -16.5, 5.94], [18.5, -18, 6.8], [18.85, -18.95, 6.89], [19.2, -18.45, 7.06],
    // 19.2-21.25 s: down onto the track again, coming back across it.
    [19.5, -17.06, 6.06], [19.75, -14.89, 2.7], [20, -11.26, -4.07], [20.25, -6.92, -13.45],
    [20.5, -2.49, -24.06], [20.75, 0.58, -33.88], [21, 2.42, -41], [21.25, 3.75, -43.49],
    // 21.25-24 s: up and left in one sweep to the pyramid; held.
    [21.5, 5.65, -39.3], [21.75, 9.1, -30.37], [22, 15.79, -20.91], [22.25, 24.06, -12.03],
    [22.5, 30.41, -4.79], [22.75, 33.61, -0.49], [23, 34.21, 1.82], [23.25, 34.04, 2.98],
    [23.5, 33.99, 3.99], [24, 34.29, 2.94],
    // 24-26 s: check the track; the turn back is spread over a second.
    [24.25, 33.66, 0.03], [24.5, 31.74, -5.76], [24.75, 27.8, -14.49], [25, 21.63, -24.83],
    [25.25, 14.46, -34.23], [25.5, 8.38, -41.65], [25.75, 4.85, -45.99], [26, 3.99, -46.81],
    // 26-30 s: up along the crest to the outcrop; the rise slows, and the look eases right.
    [26.25, 3.59, -44.66], [26.5, 4.48, -39.16], [26.75, 5.79, -31.86], [27, 6.36, -23.69],
    [27.25, 7.09, -16.84], [27.5, 8.32, -12.15], [27.75, 9.52, -9.66], [28, 10.57, -8.37],
    [28.25, 11.17, -7], [28.5, 11.33, -4.82], [28.75, 10.97, -2.17], [29, 10.68, 0.34],
    [29.25, 10.39, 1.89], [29.5, 9.99, 2.89], [30, 8.02, 3.18],
  ],
  move: [[0.35, 30, 1, 0]],
  // Axe button holds. Planted at the start and lifted once the first step has passed it; a touch at
  // the foot of the bank; three plants up the bank, each held while the body walks past it; then one
  // with each look down at the track along the crest.
  axe: [[0, 1.1], [5.75, 6.5], [8.0, 10.4], [10.82, 13.15], [13.33, 14.4], [16.3, 17.1], [20.6, 21.5], [25.0, 26.0]],
};
