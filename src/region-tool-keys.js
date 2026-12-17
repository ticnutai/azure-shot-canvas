// The keys of the marking tools on the frozen screen. They work only while that screen is open, so a single key is
// enough and no other program is disturbed. Keys are physical places, the same in Hebrew and English keyboard layouts.
(function (root) {
  const TOOLS = Object.freeze([
    { tool: 'move', label: 'הזזה', title: 'בחירה, הזזה ושינוי גודל', key: 'KeyV' },
    { tool: 'arrow', label: 'חץ', title: 'חץ', key: 'KeyA' },
    { tool: 'rect', label: 'מלבן', title: 'מלבן', key: 'KeyR' },
    { tool: 'pen', label: 'עט', title: 'עט', key: 'KeyP' },
    { tool: 'smartpen', label: 'עט חכם', title: 'עט חכם – מצייר ביד ומיישר לקו, עיגול או מלבן', key: 'KeyS' },
    { tool: 'text', label: 'טקסט', title: 'טקסט', key: 'KeyT' },
    { tool: 'blur', label: 'טשטוש', title: 'טשטוש מידע', key: 'KeyB' },
    { tool: 'number', label: 'מספור', title: 'מספור שלבים', key: 'KeyN' },
    // Its key once more goes on to the next way of pointing: a box, a brush, a click on an item.
    { tool: 'erase', label: 'מחיקה', title: 'מחיקה חכמה: מלבן, מברשת או לחיצה על פריט', key: 'KeyE' },
    // More marks, added to the toolbar from the "+" panel (they work by their key even when not on the toolbar).
    { tool: 'line', label: 'קו', title: 'קו ישר', key: 'KeyL', extra: true },
    { tool: 'darrow', label: 'חץ כפול', title: 'חץ לשני הכיוונים', key: 'KeyD', extra: true },
    { tool: 'ellipse', label: 'עיגול', title: 'עיגול או אליפסה', key: 'KeyO', extra: true },
    { tool: 'highlight', label: 'מדגש', title: 'מדגש: צבע שקוף מעל טקסט', key: 'KeyH', extra: true }
  ]);
  // Line thickness of the marks.
  const WIDTHS = Object.freeze({ thin: 2, medium: 4, thick: 7 });
  // Every key that makes sense alone. Kept out: Escape, Enter, Delete and Backspace have their own work on this screen,
  // the Shift-like keys only change other keys, and Print Screen reaches the page only when it is let go.
  const USABLE = /^(?:Key[A-Z]|Digit[0-9]|F(?:[1-9]|1[0-9]|2[0-4])|Numpad(?:[0-9]|Add|Subtract|Multiply|Divide|Decimal)|Minus|Equal|BracketLeft|BracketRight|Semicolon|Quote|Comma|Period|Slash|Backslash|IntlBackslash|Backquote|Space|Tab|Arrow(?:Up|Down|Left|Right)|Home|End|PageUp|PageDown|Insert)$/;
  const KEY_NAMES = Object.freeze({
    Minus: '-', Equal: '=', BracketLeft: '[', BracketRight: ']', Semicolon: ';', Quote: "'", Comma: ',', Period: '.', Slash: '/', Backslash: '\\', IntlBackslash: '\\', Backquote: '`',
    Space: 'רווח', Tab: 'טאב', ArrowUp: '↑', ArrowDown: '↓', ArrowLeft: '←', ArrowRight: '→', Home: 'הום', End: 'אנד', PageUp: 'עמוד למעלה', PageDown: 'עמוד למטה', Insert: 'אינסרט',
    NumpadAdd: 'מספרים +', NumpadSubtract: 'מספרים -', NumpadMultiply: 'מספרים *', NumpadDivide: 'מספרים /', NumpadDecimal: 'מספרים .'
  });
  const defaults = () => Object.fromEntries(TOOLS.map(({ tool, key }) => [tool, key]));
  const labelOf = (tool) => TOOLS.find((item) => item.tool === tool)?.label || '';
  const keyLabel = (code) => (code ? KEY_NAMES[code] || code.replace(/^Key|^Digit/, '').replace(/^Numpad/, 'מספרים ') : '');
  const toolForKey = (keys, code) => Object.keys(keys).find((tool) => keys[tool] === code) || null;

  // A saved map, trusted only as far as it is sound: a tool keeps a usable key of its own, or an empty one by choice;
  // anything else takes the default, and a key two tools claim stays with the first.
  function normalize(saved) {
    const given = saved && typeof saved === 'object' ? saved : {};
    const keys = {};
    for (const { tool, key } of TOOLS) {
      const wanted = Object.hasOwn(given, tool) && (given[tool] === '' || USABLE.test(given[tool])) ? given[tool] : key;
      keys[tool] = wanted && toolForKey(keys, wanted) ? '' : wanted;
    }
    return keys;
  }
  // Whether a key can go to a tool, and in Hebrew why not.
  function check(keys, tool, code) {
    if (!USABLE.test(code)) return { ok: false, message: 'המקש הזה שמור לפעולה אחרת במסך, בחרו מקש אחר' };
    const owner = toolForKey(keys, code);
    if (owner && owner !== tool) return { ok: false, message: `המקש ${keyLabel(code)} כבר משמש את "${labelOf(owner)}"` };
    return { ok: true, message: '' };
  }

  // Which tools are on the toolbar. "move" always is; the others as saved, or the usual ones.
  function normalizeShown(saved) {
    const given = saved && typeof saved === 'object' ? saved : {};
    return Object.fromEntries(TOOLS.map(({ tool, extra }) => [tool, tool === 'move' ? true : typeof given[tool] === 'boolean' ? given[tool] : !extra]));
  }
  const normalizeWidth = (value) => (Object.hasOwn(WIDTHS, value) ? value : 'medium');

  // The order of the tools on the toolbar (and in the "+" panel), changed by dragging. A saved order is kept as far as
  // it names real tools, each once; tools it does not name come after, in the usual order.
  const USUAL_ORDER = Object.freeze(['move', 'arrow', 'darrow', 'line', 'rect', 'ellipse', 'pen', 'smartpen', 'highlight', 'text', 'blur', 'number', 'erase']);
  function normalizeOrder(saved) {
    const order = [];
    for (const name of Array.isArray(saved) ? saved : []) if (USUAL_ORDER.includes(name) && !order.includes(name)) order.push(name);
    for (const name of USUAL_ORDER) if (!order.includes(name)) order.push(name);
    return order;
  }
  // The order with one tool taken out and put before another (null: at the end).
  function moveInOrder(order, name, before) {
    const rest = normalizeOrder(order).filter((item) => item !== name);
    const at = before && before !== name ? rest.indexOf(before) : -1;
    rest.splice(at < 0 ? rest.length : at, 0, name);
    return rest;
  }

  const api = { TOOLS, USUAL_ORDER, WIDTHS, check, defaults, keyLabel, labelOf, moveInOrder, normalize, normalizeOrder, normalizeShown, normalizeWidth, toolForKey };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.AurumToolKeys = api;
})(typeof window !== 'undefined' ? window : globalThis);
