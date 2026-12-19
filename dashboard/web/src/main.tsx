import { createRoot } from 'react-dom/client';
import '@fontsource-variable/inter';
import '@fontsource/pixelify-sans/500.css';
import '@fontsource/pixelify-sans/700.css';
import { App } from './App';
import { applyTokens } from './tokens';
import './style.css';

applyTokens(document.documentElement);
createRoot(document.getElementById('root')!).render(<App />);
