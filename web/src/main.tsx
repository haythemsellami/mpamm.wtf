import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { DashboardProvider } from './store';
import { App } from './v2/App';
import { QuoteCanvas } from './components/QuoteCanvas';
import { parseChartView } from './lib/chart-view-route';
import './index.css';

const popup = parseChartView(location.search);
const root = document.getElementById('root')!;
if (popup) root.style.paddingBottom = '0'; // the popup's 100dvh canvas must not add #root's 40px and scroll

createRoot(root).render(
  <StrictMode>
    <DashboardProvider chartOnly={popup ?? undefined}>{popup ? <QuoteCanvas fill /> : <App />}</DashboardProvider>
  </StrictMode>,
);
