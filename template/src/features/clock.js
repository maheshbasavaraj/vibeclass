// Sample feature: a live Class Clock in IST. Demonstrates the feature contract.
export const id = 'clock';
export const title = 'Class Clock';

const IST_ZONE = 'Asia/Kolkata';

/** Pure helper: format a Date as HH:MM:SS in the given time zone (default IST). */
export function formatTime(date = new Date(), timeZone = IST_ZONE) {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone,
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  }).formatToParts(date);
  const pick = (type) => parts.find((p) => p.type === type)?.value ?? '00';
  return `${pick('hour')}:${pick('minute')}:${pick('second')}`;
}

/** Pure helper: "Good morning/afternoon/evening" in IST for a Date. */
export function greeting(date = new Date(), timeZone = IST_ZONE) {
  const hour = Number(
    new Intl.DateTimeFormat('en-GB', { timeZone, hour: '2-digit', hour12: false }).format(date),
  );
  if (hour < 5) return 'Burning the midnight oil';
  if (hour < 12) return 'Good morning';
  if (hour < 17) return 'Good afternoon';
  return 'Good evening';
}

export function mount(root) {
  const wrap = document.createElement('div');
  wrap.className = 'clock-widget';

  const face = document.createElement('div');
  face.className = 'clock-face';
  face.textContent = formatTime(new Date());
  face.setAttribute('role', 'timer');
  face.setAttribute('aria-label', 'Current time in India Standard Time');

  const greet = document.createElement('p');
  greet.className = 'clock-greet';
  greet.textContent = `${greeting(new Date())}, VibeClass!`;

  const meta = document.createElement('p');
  meta.className = 'clock-meta';
  meta.textContent = '🇮🇳 Asia/Kolkata · ticks every second';

  wrap.append(face, greet, meta);
  root.append(wrap);

  const timer = setInterval(() => {
    if (!face.isConnected) {
      clearInterval(timer);
      return;
    }
    face.textContent = formatTime(new Date());
  }, 1000);
}
