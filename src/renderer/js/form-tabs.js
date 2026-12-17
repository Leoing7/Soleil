import { h, setAttr, toggleClass } from './ui.js';

export function formTabs(sections, label, prefix) {
  const tabs = h('div.seg.host-form-tabs', { role: 'tablist', 'aria-label': label });
  const views = sections.map(([label, panel], i) => {
    const id = `${prefix}-form-${i}-${crypto.randomUUID()}`;
    setAttr(panel, 'id', `${id}-panel`);
    setAttr(panel, 'role', 'tabpanel');
    setAttr(panel, 'aria-labelledby', id);
    const tab = h('button', { type: 'button', id, role: 'tab', 'aria-controls': panel.id,
      onclick: () => show(i) }, label);
    tabs.append(tab);
    return { panel, tab };
  });
  const show = (index) => views.forEach(({ tab, panel }, i) => {
    const active = i === index;
    toggleClass(tab, 'on', active);
    toggleClass(panel, 'hidden', !active);
    setAttr(tab, 'aria-selected', active);
    setAttr(tab, 'tabindex', active ? '0' : '-1');
  });
  tabs.addEventListener('keydown', (e) => {
    const index = views.findIndex(({ tab }) => tab === e.target);
    const next = { Home: 0, End: views.length - 1, ArrowLeft: index - 1, ArrowRight: index + 1 }[e.key];
    if (index < 0 || next === undefined) return;
    e.preventDefault();
    const i = (next + views.length) % views.length;
    show(i);
    views[i].tab.focus();
  });
  show(0);
  return { views, show, body: h('div.host-form', tabs, views.map(({ panel }) => panel)) };
}
