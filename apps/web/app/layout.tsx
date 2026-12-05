import type { Metadata, Viewport } from 'next';
import { JetBrains_Mono } from 'next/font/google';
import './globals.css';

// Clash Display (display) and Switzer (text) come from Fontshare's own font API: their licence allows that delivery and
// self-hosting, but not shipping the font files in a public repository. JetBrains Mono sets hashes, ids and figures.
const mono = JetBrains_Mono({ subsets: ['latin'], weight: ['400', '500'], variable: '--font-jetbrains', display: 'swap' });

const FONTSHARE = 'https://api.fontshare.com/v2/css?f[]=clash-display@500,600&f[]=switzer@400,500,600&display=swap';

const ICON =
  "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 16'%3E%3Crect width='24' height='16' rx='4' fill='%230b0c0e'/%3E%3Cellipse cx='12' cy='8' rx='4' ry='6' fill='none' stroke='%23eceef1' stroke-width='1.4'/%3E%3Cellipse cx='12' cy='8' rx='6.5' ry='6' fill='none' stroke='%238fd0ff' stroke-width='1.4'/%3E%3C/svg%3E";

export const metadata: Metadata = {
  title: 'Gemel',
  description: 'One pool on two chains. One price every second.',
  icons: { icon: ICON },
};

export const viewport: Viewport = { width: 'device-width', initialScale: 1, themeColor: '#0b0c0e' };

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" className={mono.variable} suppressHydrationWarning>
      <head>
        {/* Content that waits for its reveal is hidden only when scripts run; without them everything shows. */}
        <script dangerouslySetInnerHTML={{ __html: "document.documentElement.classList.add('js')" }} />
        <link rel="preconnect" href="https://api.fontshare.com" crossOrigin="anonymous" />
        <link rel="preconnect" href="https://cdn.fontshare.com" crossOrigin="anonymous" />
        <link rel="stylesheet" href={FONTSHARE} />
      </head>
      <body>{children}</body>
    </html>
  );
}
