(() => {
  if (window.top !== window || window.__uic) return;

  const opts = {
    pointer: true,
    touch: /iPhone|iPad|Android|Mobile/.test(navigator.userAgent) || matchMedia('(pointer: coarse)').matches,
    ...window.__uicConfig,
  };

  const host = document.createElement('uic-overlay');
  host.style.cssText = 'all: initial; position: fixed; inset: 0; z-index: 2147483647; pointer-events: none;';
  const root = host.attachShadow({ mode: 'closed' });
  root.innerHTML = `
    <style>
      .cursor {
        position: fixed; left: 0; top: 0; width: 22px; height: 22px; opacity: 0;
        transition: transform 300ms ease-out, opacity 150ms;
        filter: drop-shadow(0 1px 2px rgba(0,0,0,.5));
      }
      .ripple {
        position: fixed; width: 36px; height: 36px; margin: -18px 0 0 -18px; border-radius: 50%;
        border: 3px solid rgba(255, 64, 64, .9); animation: ripple 600ms ease-out forwards;
      }
      .finger {
        position: fixed; width: 44px; height: 44px; margin: -22px 0 0 -22px; border-radius: 50%;
        background: rgba(40,40,40,.35); border: 2px solid rgba(255,255,255,.9);
        box-shadow: 0 0 0 1px rgba(0,0,0,.3);
        animation: finger 700ms ease-out forwards;
      }
      @keyframes ripple { from { transform: scale(.4); opacity: 1; } to { transform: scale(2.2); opacity: 0; } }
      @keyframes finger { 0%, 60% { opacity: 1; } to { opacity: 0; } }
    </style>
    <svg class="cursor" viewBox="0 0 22 22"><path d="M3 2 L3 18 L7.5 14 L10.5 20.5 L13 19.4 L10.1 13 L16 13 Z" fill="#fff" stroke="#000" stroke-width="1.3" stroke-linejoin="round"/></svg>`;
  const cursor = root.querySelector('.cursor');

  const mount = () => {
    const parent = document.documentElement;
    if (parent && host.parentNode !== parent) parent.appendChild(host);
  };
  new MutationObserver(mount).observe(document, { childList: true, subtree: true });
  mount();

  let placed = false;
  addEventListener('mousemove', (e) => {
    if (!opts.pointer || opts.touch) return;
    if (!placed) cursor.style.transition = 'none';
    cursor.style.transform = `translate(${e.clientX - 3}px, ${e.clientY - 2}px)`;
    if (!placed) {
      cursor.getBoundingClientRect();
      cursor.style.transition = '';
      placed = true;
    }
    cursor.style.opacity = '1';
  }, { capture: true, passive: true });

  const spawn = (cls, x, y) => {
    const el = document.createElement('div');
    el.className = cls;
    el.style.left = `${x}px`;
    el.style.top = `${y}px`;
    el.addEventListener('animationend', () => el.remove());
    root.appendChild(el);
  };
  addEventListener('pointerdown', (e) => {
    if (!opts.pointer) return;
    if (opts.touch) spawn('finger', e.clientX, e.clientY);
    spawn('ripple', e.clientX, e.clientY);
  }, { capture: true, passive: true });

  window.__uic = {
    set(next) {
      Object.assign(opts, next);
      if (!opts.pointer || opts.touch) cursor.style.opacity = '0';
    },
  };
})();
