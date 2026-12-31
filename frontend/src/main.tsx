import {createRoot} from 'react-dom/client';
import App from './App.tsx';
import './index.css';
import { protectAssets } from './utils/protectAssets';

protectAssets();

createRoot(document.getElementById('root')!).render(<App />);
