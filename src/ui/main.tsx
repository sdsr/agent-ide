import { createRoot } from 'react-dom/client';
import { App } from './App';
import { Boundary } from './Boundary';
import { watchErrors } from './errors';
import './styles.css';

watchErrors();

// What the window saved under the app's earlier name (up to 0.6.4): notifications on or off, shell, preview addresses.
for (const k of Object.keys(localStorage).filter((x) => x.startsWith('agentide.'))) {
  localStorage.setItem(`ai-de.${k.slice('agentide.'.length)}`, localStorage.getItem(k)!);
  localStorage.removeItem(k);
}

createRoot(document.getElementById('root')!).render(
  <Boundary>
    <App />
  </Boundary>,
);
