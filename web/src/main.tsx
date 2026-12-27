import { lazy, StrictMode, Suspense } from 'react';
import { createRoot } from 'react-dom/client';
import { DashboardProvider } from './store';
import { App } from './App';
import { QuoteCanvas } from './components/QuoteCanvas';
import { parseChartView } from './lib/chart-view-route';
import './index.css';

/** `?ui=v2` opens the dashboard being built (docs/dashboard-v2.md). Its own chunk: v1 loads none of it. */
const AppV2 = new URLSearchParams(location.search).get('ui') === 'v2' ? lazy(() => import('./v2/App')) : null;
const popup = parseChartView(location.search);
const root = document.getElementById('root')!;
if (popup) root.style.paddingBottom = '0'; // the popup's 100dvh canvas must not add #root's 40px and scroll

createRoot(root).render(
  <StrictMode>
    <DashboardProvider chartOnly={popup ?? undefined}>
      {popup ? (
        <QuoteCanvas fill />
      ) : AppV2 ? (
        <Suspense>
          <AppV2 />
        </Suspense>
      ) : (
        <App />
      )}
    </DashboardProvider>
  </StrictMode>,
);
