/* eslint-env browser */
// Runs in the debugger page while the video is made: draws the mouse pointer, which headless Chrome
// doesn't show, the text boxes, and an enlarged copy of the C64 picture.
(() => {
  const POINTER =
    '<svg viewBox="0 0 30 38" width="30" height="38"><path d="M3 2v28l7-6.5 4.6 10.6 5.2-2.3-4.6-10.3H25z" fill="#fff" stroke="#111" stroke-width="2" stroke-linejoin="round"/></svg>';
  const LENS_WIDTH = 800;
  const LENS_HEIGHT = 600;
  /** Distance of the frame around an element, and of boxes from the edge of the page. */
  const FRAME_GAP = 5;
  const EDGE = 16;

  function add(tag, id, parent = document.body) {
    const node = document.createElement(tag);
    node.id = id;
    parent.append(node);
    return node;
  }

  add('style', 'videoStyle', document.head).textContent = `
    #videoPointer, #videoBox, #videoFrame, #videoLens, .videoClick { position: fixed; pointer-events: none; }
    #videoPointer { left: 0; top: 0; z-index: 10004; margin: -2px 0 0 -3px; filter: drop-shadow(0 2px 3px rgba(0, 0, 0, .6)); }
    .videoClick { z-index: 10003; width: 14px; height: 14px; margin: -7px; border: 4px solid #ff5d5d; border-radius: 50%; animation: videoClick .55s ease-out forwards; }
    @keyframes videoClick { to { transform: scale(4.6); opacity: 0; } }
    #videoBox, #videoFrame, #videoLens { opacity: 0; transition: opacity .28s; }
    #videoBox.on, #videoFrame.on, #videoLens.on { opacity: 1; }
    #videoBox { z-index: 10002; max-width: 560px; padding: 16px 22px 18px; border-radius: 12px; background: #fffaf0; color: #1c1a14; box-shadow: 0 10px 40px rgba(0, 0, 0, .65); font: 21px/1.4 'Noto Sans', system-ui, sans-serif; }
    /* The dark blue of the C64 picture */
    #videoBox b { display: block; margin-bottom: 5px; font-size: 25px; line-height: 1.25; color: #2424aa; }
    #videoBox small { display: block; margin-top: 22px; font-size: 20px; line-height: 1.45; color: #5d584c; }
    #videoBox.card { max-width: 1640px; padding: 34px 54px 38px; text-align: center; font-size: 29px; line-height: 1.5; }
    #videoBox.card b { margin-bottom: 16px; font-size: 44px; }
    #videoBox.card b:last-child { margin-bottom: 0; }
    #videoBox.card div { max-width: 1260px; margin: auto; }
    #videoEnd { position: fixed; inset: 0; z-index: 10005; display: grid; place-items: center; white-space: pre; text-align: center; background: #000; color: #fff; font: 40px/1.8 'Noto Sans', system-ui, sans-serif; animation: videoFade .8s ease-in-out; }
    @keyframes videoFade { from { opacity: 0; } }
    #videoFrame { z-index: 10001; border: 4px solid #ff9d2e; border-radius: 12px; box-shadow: 0 0 0 3px rgba(0, 0, 0, .35); }
    #videoLens { z-index: 10000; right: 40px; top: 425px; padding: 4px; border: 4px solid #ff9d2e; border-radius: 12px; background: #111; box-shadow: 0 10px 40px rgba(0, 0, 0, .65); }
    #videoLens canvas { display: block; }
    #videoLens span { position: absolute; right: 14px; bottom: 12px; padding: 3px 10px; border-radius: 6px; background: rgba(0, 0, 0, .7); color: #fff; font: 600 17px 'Noto Sans', system-ui, sans-serif; }`;

  // --- pointer
  const pointer = add('div', 'videoPointer');
  pointer.innerHTML = POINTER;
  const follow = ({ clientX, clientY }) =>
    (pointer.style.transform = `translate(${clientX}px, ${clientY}px)`);
  const showClick = ({ clientX, clientY }) => {
    const ring = document.createElement('div');
    ring.className = 'videoClick';
    ring.style.left = `${clientX}px`;
    ring.style.top = `${clientY}px`;
    ring.addEventListener('animationend', () => ring.remove());
    document.body.append(ring);
  };
  addEventListener('pointermove', follow, true);
  addEventListener('pointerdown', showClick, true);

  // --- enlarged C64 picture
  const lens = add('div', 'videoLens');
  const picture = add('canvas', 'videoPicture', lens);
  picture.width = LENS_WIDTH;
  picture.height = LENS_HEIGHT;
  lens.append(
    Object.assign(document.createElement('span'), { textContent: 'Screen pane, enlarged' })
  );
  const context = picture.getContext('2d');
  context.imageSmoothingEnabled = false;
  const copyScreen = () => {
    context.drawImage(document.getElementById('screen'), 0, 0, LENS_WIDTH, LENS_HEIGHT);
    requestAnimationFrame(copyScreen);
  };
  copyScreen();

  // --- text boxes
  const frame = add('div', 'videoFrame');
  const box = add('div', 'videoBox');

  function frameAround(selectors) {
    const areas = selectors.map((s) => document.querySelector(s).getBoundingClientRect());
    const left = Math.max(2, Math.min(...areas.map((a) => a.left)) - FRAME_GAP);
    const top = Math.max(2, Math.min(...areas.map((a) => a.top)) - FRAME_GAP);
    const right = Math.min(innerWidth - 2, Math.max(...areas.map((a) => a.right)) + FRAME_GAP);
    const bottom = Math.min(innerHeight - 2, Math.max(...areas.map((a) => a.bottom)) + FRAME_GAP);
    frame.style.left = `${left}px`;
    frame.style.top = `${top}px`;
    frame.style.width = `${right - left}px`;
    frame.style.height = `${bottom - top}px`;
  }

  window.video = {
    /** `at` is the top left corner; without it, the box is a large card in the middle. */
    show({ title, text, note, at, around = [] }) {
      const part = (tag, content) =>
        Object.assign(document.createElement(tag), { textContent: content });
      box.replaceChildren(part('b', title));
      if (text) box.append(part('div', text));
      if (note) box.append(part('small', note));
      box.classList.toggle('card', !at);
      const { offsetWidth: width, offsetHeight: height } = box;
      const [x, y] = at ?? [(innerWidth - width) / 2, (innerHeight - height) / 2];
      box.style.left = `${Math.min(innerWidth - width - EDGE, x)}px`;
      box.style.top = `${Math.min(innerHeight - height - EDGE, y)}px`;
      box.classList.add('on');
      if (around.length) frameAround(around);
      frame.classList.toggle('on', around.length > 0);
    },
    hide() {
      box.classList.remove('on');
      frame.classList.remove('on');
    },
    /** Fades to black, with a line for each address in the middle. */
    end(urls) {
      add('div', 'videoEnd').textContent = urls.join('\n');
    },
    enlarge(on) {
      lens.classList.toggle('on', on);
    },
    scrollTo(target, ms) {
      const from = scrollY;
      const start = performance.now();
      return new Promise((resolve) => {
        const step = (now) => {
          const part = Math.min(1, Math.max(0, (now - start) / ms));
          scrollTo(0, from + (target - from) * part * part * (3 - 2 * part));
          if (part < 1) requestAnimationFrame(step);
          else resolve();
        };
        requestAnimationFrame(step);
      });
    },
  };
})();
