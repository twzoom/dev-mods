import { createRoot } from 'react-dom/client';
import '@fontsource-variable/inter';
import { App } from './App';
import { applyTokens } from './tokens';
import './style.css';

applyTokens(document.documentElement);
createRoot(document.getElementById('root')!).render(<App />);
