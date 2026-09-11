import { registerSW } from 'virtual:pwa-register';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import './ui/styles.css';

/**
 * `registerType: 'prompt'` — we never reload the page out from under the user.
 * A silent auto-update during a save would lose the card being written, and
 * this is a capture-first product.
 */
const updateSW = registerSW({
  onNeedRefresh() {
    window.dispatchEvent(new CustomEvent('kindling:update-available'));
  },
});

window.addEventListener('kindling:apply-update', () => void updateSW(true));

const root = document.getElementById('root');
if (!root) throw new Error('#root missing from index.html');

createRoot(root).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
