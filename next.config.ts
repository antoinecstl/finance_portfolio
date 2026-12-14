import type { NextConfig } from 'next';

const contentSecurityPolicy = [
  "default-src 'self'",
  "base-uri 'self'",
  "object-src 'none'",
  "frame-ancestors 'self'",
  "form-action 'self'",
  "img-src 'self' data: blob: https:",
  "font-src 'self' data:",
  "style-src 'self' 'unsafe-inline'",
  "script-src 'self' 'unsafe-inline' https://cdn.paddle.com https://va.vercel-scripts.com",
  "connect-src 'self' https: wss:",
  "frame-src 'self' https://*.paddle.com",
  "upgrade-insecure-requests",
].join('; ');

const securityHeaders = [
  { key: 'Content-Security-Policy', value: contentSecurityPolicy },
  {
    key: 'Strict-Transport-Security',
    value: 'max-age=63072000; includeSubDomains; preload',
  },
  { key: 'X-Content-Type-Options', value: 'nosniff' },
  { key: 'X-Frame-Options', value: 'SAMEORIGIN' },
  { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
  {
    key: 'Permissions-Policy',
    value: 'camera=(), microphone=(), geolocation=(), interest-cohort=()',
  },
];

const nextConfig: NextConfig = {
  // exceljs (import de relevés Excel) chargé par Node à l'exécution, hors bundle :
  // sa dépendance unzipper contient un require optionnel du SDK AWS (lecture S3,
  // jamais utilisée ici) que le bundler ne peut pas résoudre.
  serverExternalPackages: ['exceljs'],
  images: {
    remotePatterns: [
      { protocol: 'https', hostname: '*.supabase.co' },
      { protocol: 'https', hostname: 'lh3.googleusercontent.com' },
    ],
  },
  async headers() {
    return [
      {
        source: '/:path*',
        headers: securityHeaders,
      },
    ];
  },
  async redirects() {
    return [
      {
        source: '/alternative-finary',
        destination: '/alternatives/finary',
        permanent: true,
      },
      {
        source: '/suivi-portefeuille-excel',
        destination: '/guides/suivi-portefeuille-boursier',
        permanent: true,
      },
      {
        source: '/fonctionnalites/suivi-pea',
        destination: '/fonctionnalites/positions-pru',
        permanent: true,
      },
    ];
  },
};

export default nextConfig;
