import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { TutorialEntry } from './access/TutorialEntry';
import './tokens.css';
import './app.css';

createRoot(document.getElementById('root')!).render(<StrictMode><TutorialEntry /></StrictMode>);
