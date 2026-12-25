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
    [0, -14, -65], [0.15, -13.94, -64.92], [0.3, -13.81, -65.73], [0.45, -13.93, -66.96],
    [0.6, -14.12, -68.95], [0.75, -14.06, -69.71], [0.9, -13.66, -67], [1.05, -13.71, -62.77],
    // 1-3.5 s: the head comes up along the track first, then swings left across the valley.
    [1.25, -11.08, -54.97], [1.5, -3.99, -43.09], [1.75, 4.73, -33.71], [2, 12.27, -27.99],
    [2.25, 20.33, -24.56], [2.5, 31.02, -20.5], [2.75, 42.43, -16.42], [3, 52.99, -14.3],
    [3.25, 60.31, -13.19], [3.5, 63.02, -14.21],
    // 3.5-5.25 s: a short hold, then back to the track, dropping onto the foot of the bank.
    [3.75, 61.75, -16.73], [4, 56.7, -18.36], [4.25, 47.34, -19.06], [4.5, 34, -20.55],
    [4.75, 20.35, -24.35], [5, 9.13, -29.05], [5.25, 3, -31.2],
    // 5.25-7 s: up the track; the eye climbs the bank to its top edge and rests there.
    [5.5, 0.84, -28.81], [5.75, 0.43, -23.71], [6, -0.03, -18.11], [6.25, -1.41, -15.39],
    [6.5, -3.2, -14.16], [6.75, -6.14, -15],
    // 7-9 s: right, to the rock, and down to where the axe goes in.
    [7, -11.82, -17.21], [7.25, -20.06, -21.02], [7.5, -27.85, -25.5], [7.75, -32.77, -29.04],
    [8, -33.72, -32.03], [8.25, -35.63, -34.8], [8.5, -36.39, -39.13], [8.75, -36.15, -44.29],
    [9, -34.21, -51.39],
    // 9-13 s: back over the boots; the look drifts left, then right, while stepping up the bank.
    [9.25, -29.75, -59.97], [9.5, -21.64, -64.52], [9.75, -14.37, -67.16], [10, -6.51, -69.93],
    [10.25, -3.11, -70.17], [10.5, -0.19, -69.25], [11, 4.35, -64.66], [11.5, -1.79, -64.42],
    [12, -8.43, -66.3], [12.5, -14.77, -66.5], [12.75, -15.63, -67.34], [13, -14.2, -67.97],
    // 13-15.5 s: the head rises in one push, fastest near 13.4 s, easing left as it comes up.
    [13.25, -11.87, -63.6], [13.5, -13.07, -57.72], [13.75, -15.81, -48.44], [14, -17.91, -42.77],
    [14.25, -18.41, -37.86], [14.5, -16.73, -32.28], [14.75, -12.6, -24.8], [15, -9, -18.5],
    [15.25, -6.43, -15.32], [15.5, -4.96, -14],
    // 15.5-17 s: along the crest, with a dip toward the track.
    [15.75, -3.87, -13.73], [16, -3.4, -14.98], [16.25, -3.16, -17.44], [16.5, -3.47, -20.34],
    [16.75, -3.9, -22.54], [17, -4.37, -22.21],
    // 17-19.2 s: up and right to the dark summit; held.
    [17.25, -5.73, -18.73], [17.5, -8.01, -11.92], [17.75, -11.22, -3.82], [18, -14.28, 2.73],
    [18.25, -16.51, 5.94], [18.5, -18, 6.8], [18.85, -18.95, 6.9], [19.2, -18.45, 7.05],
    // 19.2-21.25 s: down onto the track again, coming back across it.
    [19.5, -17.07, 6.06], [19.75, -14.88, 2.7], [20, -11.26, -4.05], [20.25, -6.92, -13.45],
    [20.5, -2.51, -24.08], [20.75, 0.59, -33.92], [21, 2.4, -40.98], [21.25, 3.76, -43.46],
    // 21.25-24 s: up and left in one sweep to the pyramid; held.
    [21.5, 5.68, -39.32], [21.75, 9.09, -30.37], [22, 15.78, -20.91], [22.25, 24.07, -12.02],
    [22.5, 30.41, -4.79], [22.75, 33.61, -0.49], [23, 34.2, 1.82], [23.25, 34.03, 2.98],
    [23.5, 33.99, 3.99], [24, 34.31, 2.94],
    // 24-26 s: check the track; the turn back is spread over a second.
    [24.25, 33.66, 0.03], [24.5, 31.71, -5.76], [24.75, 27.71, -14.5], [25, 21.4, -24.83],
    [25.25, 14.03, -34.23], [25.5, 7.8, -41.65], [25.75, 4.34, -45.95], [26, 3.98, -46.81],
    // 26-30 s: up along the crest to the outcrop; the rise slows, and the look eases right.
    [26.25, 4.07, -44.66], [26.5, 5.31, -39.23], [26.75, 6.58, -31.86], [27, 7.14, -23.7],
    [27.25, 7.72, -16.82], [27.5, 8.81, -12.15], [27.75, 9.86, -9.65], [28, 10.77, -8.37],
    [28.25, 11.32, -6.99], [28.5, 11.42, -4.82], [28.75, 11.01, -2.18], [29, 10.71, 0.34],
    [29.25, 10.41, 1.9], [29.5, 9.99, 2.89], [30, 8.02, 3.18],
  ],
  move: [[0.35, 30, 1, 0]],
  // Axe button holds. Planted at the start and lifted once the first step has passed it; a touch at
  // the foot of the bank; three plants up the bank, each held while the body walks past it; then one
  // with each look down at the track along the crest.
  axe: [[0, 1.1], [5.75, 6.5], [8.0, 10.4], [10.82, 13.15], [13.33, 14.4], [16.3, 17.1], [20.6, 21.5], [25.0, 26.0]],
};
