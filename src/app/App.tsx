import { Suspense, lazy, useEffect } from 'react';
import { BrowserRouter, Routes, Route, Navigate, Link, useLocation, useNavigate } from 'react-router-dom';
import AdminAuthBridge from './AdminAuthBridge';
import AuthCallbackScreen from './AuthCallbackScreen';
import IcResolverJob from './IcResolverJob';
import LocalRecoveryBootstrap from './LocalRecoveryBootstrap';
import NativeUpdateNotice from './NativeUpdateNotice';
import NativeExpresswayPromptBootstrap from './NativeExpresswayPromptBootstrap';
import PwaBootstrap from './PwaBootstrap';
import RequireDriverProfile from './RequireDriverProfile';
import RequireAdminAccess from './RequireAdminAccess';
import RemoteSyncBootstrap from './RemoteSyncBootstrap';
import RouteTrackingSupervisor from './RouteTrackingSupervisor';
import BreakToRestConfirmationGate from './BreakToRestConfirmationGate';
import type { DriverIdentity } from '../domain/remoteTypes';
import { initializeDriverIdentity, onDriverAuthStateChange } from '../services/remoteAuth';
import { runRemoteSync } from '../services/remoteSync';
import { APP_VERSION } from './version';
import AdminMessageToastHost from '../ui/components/AdminMessageToastHost';
import OfflineStatusBanner from '../ui/components/OfflineStatusBanner';

const HomeScreen = lazy(() => import('../ui/screens/HomeScreen'));
const TripDetail = lazy(() => import('../ui/screens/TripDetail'));
const HistoryScreen = lazy(() => import('../ui/screens/HistoryScreen'));
const ReportDashboard = lazy(() => import('../ui/screens/ReportDashboard'));
const SettingsScreen = lazy(() => import('../ui/screens/SettingsScreen'));
const MessageInboxScreen = lazy(() => import('../ui/screens/MessageInboxScreen'));
const DriverLoginScreen = lazy(() => import('../ui/screens/DriverLoginScreen'));
const LoginScreen = lazy(() => import('../ui/screens/LoginScreen'));
const AdminDashboard = lazy(() => import('../ui/screens/AdminDashboard'));
const AdminDeviceDetail = lazy(() => import('../ui/screens/AdminDeviceDetail'));
const AdminTripDetail = lazy(() => import('../ui/screens/AdminTripDetail'));
const OperationPlanScreen = lazy(() => import('../features/operationPlan/OperationPlanScreen'));
const AdminOperationPlanScreen = lazy(() => import('../features/operationPlan/AdminOperationPlanScreen'));

// Keep routing aligned with the Vite base URL.
const routerBase = import.meta.env.BASE_URL;

function canUseDriverHome(identity: DriverIdentity) {
  return identity.configured && identity.authInitialized && identity.profileComplete && identity.approvalStatus === 'approved';
}

function NotFoundScreen() {
  return (
    <div className="screen-shell">
      <div className="screen-card screen-card--narrow">
        <div className="screen-card__eyebrow">TrackLog</div>
        <h1 className="screen-card__title">ページが見つかりません</h1>
        <p className="settings-note">URLを確認するか、目的の画面へ戻ってください。</p>
        <div className="screen-card__actions">
          <Link to="/" className="pill-link">ホームへ</Link>
          <Link to="/login" className="pill-link">管理者ログイン</Link>
        </div>
      </div>
    </div>
  );
}

function AppShell() {
  const location = useLocation();
  const navigate = useNavigate();
  const authRoute =
    location.pathname.startsWith('/login') ||
    location.pathname.startsWith('/admin') ||
    location.pathname.startsWith('/driver-login') ||
    location.pathname.startsWith('/auth/');

  useEffect(() => {
    let active = true;
    const unsubscribe = onDriverAuthStateChange(event => {
      void (async () => {
        if (event === 'SIGNED_IN') {
          try {
            const identity = await initializeDriverIdentity();
            await runRemoteSync('driver-auth').catch(error => {
              console.error(error);
            });
            if (!active) return;
            if (canUseDriverHome(identity) && (location.pathname === '/settings' || location.pathname === '/driver-login')) {
              navigate('/', { replace: true });
            } else if (location.pathname === '/driver-login') {
              navigate('/settings', { replace: true });
            }
          } catch (error) {
            console.error(error);
          }
          return;
        }
        void runRemoteSync('driver-auth');
      })();
    });
    return () => {
      active = false;
      unsubscribe();
    };
  }, [location.pathname, navigate]);

  return (
    <>
      <AdminAuthBridge />
      <PwaBootstrap />
      <NativeExpresswayPromptBootstrap />
      {!authRoute && (
        <>
          <OfflineStatusBanner />
          <IcResolverJob />
          <LocalRecoveryBootstrap />
          <NativeUpdateNotice />
          <AdminMessageToastHost />
          <RouteTrackingSupervisor />
          <BreakToRestConfirmationGate />
          <RemoteSyncBootstrap />
        </>
      )}
      <Suspense fallback={<div style={{ padding: 24, color: '#fff' }}>読み込み中…</div>}>
        <Routes>
          <Route path="/setup" element={<Navigate to="/" replace />} />
          <Route path="/" element={<RequireDriverProfile><HomeScreen /></RequireDriverProfile>} />
          <Route path="/settings" element={<RequireDriverProfile><SettingsScreen /></RequireDriverProfile>} />
          <Route path="/trip/:tripId" element={<RequireDriverProfile><TripDetail /></RequireDriverProfile>} />
          <Route path="/history" element={<RequireDriverProfile><HistoryScreen /></RequireDriverProfile>} />
          <Route path="/report" element={<RequireDriverProfile><ReportDashboard /></RequireDriverProfile>} />
          <Route path="/messages" element={<RequireDriverProfile><MessageInboxScreen /></RequireDriverProfile>} />
          <Route path="/operation-plan" element={<RequireDriverProfile><OperationPlanScreen /></RequireDriverProfile>} />
          <Route path="/driver-login" element={<DriverLoginScreen />} />
          <Route path="/login" element={<LoginScreen />} />
          <Route path="/admin/login" element={<Navigate to="/login" replace />} />
          <Route path="/auth/driver/callback" element={<AuthCallbackScreen role="driver" />} />
          <Route path="/auth/admin/callback" element={<AuthCallbackScreen role="admin" />} />
          <Route path="/admin" element={<RequireAdminAccess><AdminDashboard /></RequireAdminAccess>} />
          <Route path="/admin/operation-plan" element={<RequireAdminAccess><AdminOperationPlanScreen /></RequireAdminAccess>} />
          <Route path="/admin/devices/:deviceId" element={<RequireAdminAccess><AdminDeviceDetail /></RequireAdminAccess>} />
          <Route path="/admin/trips/:tripId" element={<RequireAdminAccess><AdminTripDetail /></RequireAdminAccess>} />
          <Route path="*" element={<NotFoundScreen />} />
        </Routes>
      </Suspense>
      <div
        style={{
          position: 'fixed',
          right: 10,
          bottom: 10,
          opacity: 0.5,
          fontSize: 12,
        }}
      >
        v{APP_VERSION}
      </div>
    </>
  );
}

/**
 * App configures the top-level routing and persistent components for the
 * native app. Operator-only jobs are skipped on admin routes so the web
 * management UI does not start local recovery or route tracking workers.
 */
export default function App() {
  return (
    <BrowserRouter basename={routerBase}>
      <AppShell />
    </BrowserRouter>
  );
}
