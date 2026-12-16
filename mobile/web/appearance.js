// @ts-check
// Keep the switch and the rendered page in sync even if storage rejects the update.
let saved = false;
let saving = false;
function render(value) {
  document.documentElement.toggleAttribute('data-lite', value);
  const control = document.querySelector('input[name="lite"]');
  if (control) { control.checked = value; control.disabled = saving; }
}
export function restoreLite(value) {
  if (saving) return;
  saved = value === true;
  render(saved);
}
export function bindLite(control, persist, failed) {
  control.checked = saved;
  control.disabled = saving;
  control.addEventListener('change', async () => {
    if (saving) return;
    saving = true;
    const lite = control.checked;
    render(lite);
    try {
      const result = await persist({ lite });
      if (result?.lite !== lite) throw new Error('显示设置未保存');
      saved = lite;
    } catch (error) { failed(error); }
    finally { saving = false; render(saved); }
  });
}
