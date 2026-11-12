import { NextResponse } from 'next/server';
import { verifySession } from './lib/auth';

const PUBLIC_PATHS = [
  '/',
  '/login',
  '/signup',
  '/forgot-password',
  '/offline',
  '/preview',
  '/services',
  '/international-quote',
  '/terms',
  '/privacy',
];

const PUBLIC_API_PATHS = [
  '/api/auth/login',
  '/api/auth/google',
  '/api/auth/signup',
  '/api/auth/forgot-password',
  '/api/auth/reset-password',
  '/api/cron/process-schedules',
  // Dispatch sweep — authenticated inside the route (CRON_SECRET or the pg_cron token)
  '/api/cron/dispatch',
  '/api/stripe/webhook',
  '/api/external/orders',
  '/api/wallet/paynow-qr',
  // Pre-launch preview signup — public, rate-limited inside the route
  '/api/preview-signup',
  // International Express / Air freight quote request — public, rate-limited + honeypot inside the route
  '/api/quote-request',
  // Bank-alert auto reconciliation — authenticated inside the route
  // by PAYNOW_ALERT_SECRET (Bearer), not by a user session.
  '/api/wallet/paynow-incoming',
  // Canonical Stripe wallet webhook — authenticated by Stripe signature.
  '/api/payment/stripe-webhook',
];

// Paths accessible when logged in but unverified
const VERIFY_ALLOWED_PATHS = [
  '/verify-email',
];

const VERIFY_ALLOWED_API_PATHS = [
  '/api/auth/verify-email',
  '/api/auth/resend-verification',
  '/api/auth/logout',
  '/api/auth/me',
  '/api/auth/profile',
  '/api/upload',
];

// Role-based page prefixes
const ROLE_PREFIXES = {
  '/admin': 'admin',
  '/client': 'client',
  '/driver': 'driver',
};

// Allowed origins for CSRF validation
const ALLOWED_ORIGINS = [
  process.env.NEXT_PUBLIC_SITE_URL,
  process.env.NEXT_PUBLIC_APP_URL,
  'https://tcgexpress.sg',
  'https://www.tcgexpress.sg',
  'https://tcg-express.vercel.app',
  'https://app.techchainglobal.com',
  'https://express.techchainglobal.com',
  'http://localhost:8081',
  'exp://localhost:8081',
  'exp://192.168.0.0/8081',
].filter(Boolean);

const EXPO_GO_ORIGIN_REGEX = /^exp:\/\/(localhost|(\d{1,3}\.){3}\d{1,3})(:\d+)?/i;

function isAllowedOrigin(url) {
  if (!url) return false;
  // Exact match or startsWith for configured origins
  if (ALLOWED_ORIGINS.some(ao => url.startsWith(ao))) return true;
  // Allow Expo Go scheme for local development
  if (EXPO_GO_ORIGIN_REGEX.test(url)) return true;
  // Allow any *.vercel.app preview/deployment URL
  if (/^https:\/\/[a-z0-9-]+\.vercel\.app/i.test(url)) return true;
  // Allow localhost / 127.0.0.1 (any port) in development
  if (/^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?/.test(url)) return true;
  return false;
}

function checkOrigin(request) {
  const origin = request.headers.get('origin');
  const referer = request.headers.get('referer');
  // Mobile apps send Bearer tokens and no origin — allow them
  const authHeader = request.headers.get('authorization');
  if (authHeader?.startsWith('Bearer ')) return true;
  // Stripe webhooks have no origin
  if (request.headers.get('stripe-signature')) return true;
  // No origin/referer: allow (mobile browsers, server-side, cron, etc.)
  if (!origin && !referer) return true;
  // Check origin header first
  if (origin) return isAllowedOrigin(origin);
  // Fall back to referer
  if (referer) return isAllowedOrigin(referer);
  return true;
}

function withCors(response) {
  response.headers.set('Access-Control-Allow-Origin', '*');
  response.headers.set('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
  response.headers.set('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  return response;
}

export async function middleware(request) {
  const { pathname } = request.nextUrl;
  const isApiRoute = pathname.startsWith('/api/');

  // Handle CORS preflight
  if (isApiRoute && request.method === 'OPTIONS') {
    return new NextResponse(null, {
      status: 200,
      headers: {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type, Authorization',
      },
    });
  }

  // Domain redirect: express.techchainglobal.com → app.techchainglobal.com
  const host = request.headers.get('host') || '';
  if (host === 'express.techchainglobal.com') {
    const url = request.nextUrl.clone();
    url.host = 'app.techchainglobal.com';
    return NextResponse.redirect(url, 301);
  }

  // /driver/register → /signup?role=driver
  if (pathname === '/driver/register') {
    const signupUrl = new URL('/signup', request.url);
    signupUrl.searchParams.set('role', 'driver');
    return NextResponse.redirect(signupUrl, 301);
  }

  // Public pages — no auth required
  if (PUBLIC_PATHS.includes(pathname)) {
    return NextResponse.next();
  }

  // Public API routes — no auth required (skip CSRF for login/signup/etc.)
  if (PUBLIC_API_PATHS.includes(pathname)) {
    return withCors(NextResponse.next());
  }

  // CSRF: validate Origin/Referer on state-changing API requests (after public paths bypass)
  if (pathname.startsWith('/api/') && ['POST', 'PUT', 'PATCH', 'DELETE'].includes(request.method)) {
    if (!checkOrigin(request)) {
      return withCors(NextResponse.json({ error: 'Forbidden: invalid origin' }, { status: 403 }));
    }
  }

  // GET /api/admin/settings is public (commission rate)
  if (pathname === '/api/admin/settings' && request.method === 'GET') {
    return withCors(NextResponse.next());
  }

  // Read session from cookie or Authorization header (mobile)
  const cookieToken = request.cookies.get('session')?.value;
  const authHeader = request.headers.get('authorization');
  const bearerToken = authHeader?.startsWith('Bearer ') ? authHeader.slice(7) : null;
  const token = cookieToken || bearerToken;
  const session = token ? await verifySession(token) : null;

  if (!session) {
    if (isApiRoute) {
      return withCors(NextResponse.json({ error: 'Unauthorized' }, { status: 401 }));
    }
    const loginUrl = new URL('/login', request.url);
    loginUrl.searchParams.set('redirect', pathname);
    return NextResponse.redirect(loginUrl);
  }

  // Email verification enforcement
  if (!session.isVerified) {
    // Always allow verification-related API paths
    if (VERIFY_ALLOWED_API_PATHS.includes(pathname)) {
      // Fall through to set headers below
    } else if (VERIFY_ALLOWED_PATHS.includes(pathname)) {
      // Allow verify-email page — fall through
    } else if (isApiRoute) {
      // Block other API routes for unverified users
      return withCors(NextResponse.json({ error: 'Email not verified' }, { status: 403 }));
    } else {
      // Redirect unverified users to verify-email page
      const verifyUrl = new URL('/verify-email', request.url);
      return NextResponse.redirect(verifyUrl);
    }
  }

  // Role-based page protection (only for verified users on role-prefixed pages)
  if (!isApiRoute && session.isVerified) {
    for (const [prefix, requiredRole] of Object.entries(ROLE_PREFIXES)) {
      if (pathname.startsWith(prefix) && session.role !== requiredRole) {
        const loginUrl = new URL('/login', request.url);
        return NextResponse.redirect(loginUrl);
      }
    }
  }

  // Set session headers on the request for API routes to read
  const requestHeaders = new Headers(request.headers);
  requestHeaders.set('x-user-id', session.userId);
  requestHeaders.set('x-user-role', session.role);
  requestHeaders.set('x-user-email', session.email);
  requestHeaders.set('x-user-verified', String(session.isVerified));

  const response = NextResponse.next({
    request: { headers: requestHeaders },
  });

  if (isApiRoute) return withCors(response);
  return response;
}

export const config = {
  // Static public assets must be excluded here or the auth check below sends
  // them to /login. That is what made every artwork PDF link we emailed to
  // printers land on a sign-in page — they reported it as "need to register".
  // .pdf and the /artwork/ folder are excluded for that reason.
  // .jpg/.jpeg/.webp and /og/ too — link-preview images (og:image) must load without a login.
  matcher: [
    '/((?!_next/static|_next/image|favicon.ico|icons/.*|artwork/.*|og/.*|sw.js|manifest.json|.*\\.png$|.*\\.jpg$|.*\\.jpeg$|.*\\.webp$|.*\\.svg$|.*\\.pdf$).*)',
  ],
};
