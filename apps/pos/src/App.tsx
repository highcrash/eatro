import { useEffect, useState } from 'react';
import { Routes, Route, Navigate } from 'react-router-dom';

import { useAuthStore } from './store/auth.store';
import { api } from './lib/api';
import { isDesktop } from './lib/print-receipt';
import LoginPage from './pages/LoginPage';
import PosLayout from './layouts/PosLayout';
import OrderPage from './pages/OrderPage';
import TablesPage from './pages/TablesPage';
import KitchenPage from './pages/KitchenPage';
import SalesReportPage from './pages/SalesReportPage';
import PosCustomersPage from './pages/PosCustomersPage';
import PosPurchasingPage from './pages/PosPurchasingPage';
import PosFinancePage from './pages/PosFinancePage';
import PosPreReadyPage from './pages/PosPreReadyPage';
import PosReservationsPage from './pages/PosReservationsPage';
import CustomerDisplayPage from './pages/CustomerDisplayPage';

const ACCESS_CHECK_MS = 5 * 60_000;

/**
 * Signs the person out when "Can access POS" is un-ticked for them, also
 * when they were already logged in. Only a clear "no" from the server
 * counts: a failed request must never end a shift.
 */
function usePosAccessCheck(isAuthenticated: boolean): string {
  const [notice, setNotice] = useState('');
  useEffect(() => {
    // The desktop terminal has its own check at the lock screen.
    if (!isAuthenticated || isDesktop()) return;
    setNotice('');
    const check = async () => {
      const token = useAuthStore.getState().accessToken;
      if (!token) return;
      const userId = useAuthStore.getState().user?.id;
      const res = await api.get<{ allowed?: boolean }>('/auth/pos-access').catch(() => null);
      if (res?.allowed !== false || useAuthStore.getState().user?.id !== userId) return;
      setNotice('POS access has been disabled for this account');
      useAuthStore.getState().clearAuth();
    };
    const onVisible = () => {
      if (document.visibilityState === 'visible') void check();
    };
    void check();
    const timer = setInterval(() => void check(), ACCESS_CHECK_MS);
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [isAuthenticated]);
  return notice;
}

export default function App() {
  const isAuthenticated = useAuthStore((s) => s.isAuthenticated);
  const notice = usePosAccessCheck(isAuthenticated);

  // Customer-display runs on a separate device (second monitor / tablet)
  // and hits a public /orders/display/:tableId endpoint, so it has to
  // be reachable without a cashier login. Route it outside the auth
  // wall. Everything else still requires auth.
  if (typeof window !== 'undefined' && window.location.pathname.startsWith('/customer-display')) {
    return (
      <Routes>
        <Route path="/customer-display/:tableId?" element={<CustomerDisplayPage />} />
      </Routes>
    );
  }

  if (!isAuthenticated) {
    return <LoginPage notice={notice} />;
  }

  return (
    <Routes>
      <Route element={<PosLayout />}>
        <Route index element={<Navigate to="/tables" replace />} />
        <Route path="/tables" element={<TablesPage />} />
        <Route path="/order/:tableId?" element={<OrderPage />} />
        <Route path="/customers" element={<PosCustomersPage />} />
        <Route path="/purchasing" element={<PosPurchasingPage />} />
        <Route path="/finance" element={<PosFinancePage />} />
        <Route path="/pre-ready" element={<PosPreReadyPage />} />
        <Route path="/reservations" element={<PosReservationsPage />} />
        <Route path="/kitchen" element={<KitchenPage />} />
        <Route path="/reports/sales" element={<SalesReportPage />} />
      </Route>
    </Routes>
  );
}
