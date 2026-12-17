// The notebook's entries (passwords left out), loaded from the main process and kept current.
const deck = window.deck;
let items = [];

export const nbItems = () => items;

export async function nbLoad() {
  try { items = await deck.invoke('nb:list'); } catch { items = []; }
  return items;
}
