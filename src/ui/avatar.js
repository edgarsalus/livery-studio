// Round initials badge for a person's name, coloured from the name.
const initials = (n) => (String(n || '?').trim().split(/\s+/).map((w) => w[0]).join('').slice(0, 2) || '?').toUpperCase();
function hue(name) {
  let h = 0;
  for (const ch of String(name || '')) h = (h * 31 + ch.charCodeAt(0)) % 360;
  return h;
}
export function avatar(name, cls = 'av') {
  const a = document.createElement('span');
  a.className = cls;
  a.textContent = initials(name);
  a.style.background = `hsl(${hue(name)} 55% 42%)`;
  a.title = name || '';
  return a;
}
