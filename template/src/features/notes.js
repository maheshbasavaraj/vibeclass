// Sample feature: Class Shout-Out — a random hype generator. Pure logic exported for tests.
export const id = 'notes';
export const title = 'Class Shout-Out';

export const SHOUTS = [
  '🔥 {name} just pushed clean code on the first try. Legend.',
  '🚀 {name} shipped a feature and the build stayed green. Respect.',
  '💡 {name} found a bug before the gate did. Big-brain energy.',
  '🎯 {name} wrote a test that actually tests something. Rare and beautiful.',
  '⚡ {name} refactored a mess into a masterpiece. Chef’s kiss.',
  '🧠 {name} explained their code in one sentence. Communication goals.',
  '🌮 {name} is on a merge streak — someone get them a victory taco.',
  '🛸 {name} turned a weird idea into a working feature. Alien genius.',
  '🎸 {name} kept the sprint alive when the timer was at 0:04.',
  '🌈 {name} fixed the bug nobody else could reproduce.',
  '🏆 {name} is the reason the preview looks this good.',
  '✨ {name} asked a great question and unblocked the whole room.',
];

const NAMES = ['Asha', 'Rohan', 'Meera', 'Kabir', 'Zara', 'Ishaan', 'Ananya', 'Vivaan', 'Diya', 'Arjun'];

/**
 * Pick a random shout from `list` using `rng` (a function returning [0, 1)).
 * Pure: does not touch list contents or read Date/Math.random unless rng defaults to Math.random.
 */
export function pickShout(list = SHOUTS, rng = Math.random) {
  if (!Array.isArray(list) || list.length === 0) return '';
  const roll = typeof rng === 'function' ? Number(rng()) : Math.random();
  const safe = Number.isFinite(roll) ? Math.min(Math.max(roll, 0), 0.9999999999) : 0;
  return String(list[Math.floor(safe * list.length)]);
}

/** Pure helper: fill {name} / {others} placeholders in a shout template. */
export function fillShout(template, name = 'Someone', others = 'the class') {
  return String(template ?? '')
    .replaceAll('{name}', String(name))
    .replaceAll('{others}', String(others));
}

/** Pure helper: pick a name different from `exclude`. */
export function pickName(rng = Math.random, exclude = null) {
  const pool = exclude ? NAMES.filter((n) => n !== exclude) : NAMES;
  const roll = Number(rng());
  const safe = Number.isFinite(roll) ? Math.min(Math.max(roll, 0), 0.9999999999) : 0;
  return pool[Math.floor(safe * pool.length)];
}

export function mount(root) {
  const wrap = document.createElement('div');
  wrap.className = 'shout-widget';

  const display = document.createElement('p');
  display.className = 'shout-display';
  display.setAttribute('aria-live', 'polite');
  display.textContent = 'Hit the button for a class shout-out! 🎤';

  const actions = document.createElement('div');
  actions.className = 'shout-actions';

  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'btn';
  button.textContent = 'Shout someone out 🎉';

  const counter = document.createElement('span');
  counter.className = 'shout-count';
  counter.textContent = '0 shouts';

  let last = null;
  let count = 0;

  button.addEventListener('click', () => {
    // Avoid repeating the exact same shout twice in a row.
    const pool = SHOUTS.length > 1 && last ? SHOUTS.filter((s) => s !== last) : SHOUTS;
    const template = pickShout(pool, Math.random);
    last = template;
    count += 1;
    display.textContent = fillShout(template, pickName(Math.random));
    counter.textContent = `${count} shout${count === 1 ? '' : 's'}`;
    display.classList.remove('shout-pop');
    // restart the pop animation
    void display.offsetWidth;
    display.classList.add('shout-pop');
  });

  actions.append(button, counter);
  wrap.append(display, actions);
  root.append(wrap);
}
