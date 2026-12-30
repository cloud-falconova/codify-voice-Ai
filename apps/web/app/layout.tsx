import type { Metadata, Viewport } from 'next';
import { Anek_Latin, Noto_Sans, Noto_Sans_Telugu } from 'next/font/google';
import type { ReactNode } from 'react';
import './globals.css';

// Self-hosted at build time by next/font (no runtime request to Google; CSP font-src 'self').
// Anek is an Indian type family with Latin and Telugu members; Noto Sans + Noto Sans Telugu carry
// body text so Telugu and English mix with consistent metrics and tabular figures.
const anek = Anek_Latin({ subsets: ['latin'], variable: '--font-anek', display: 'swap' });
const noto = Noto_Sans({ subsets: ['latin'], variable: '--font-noto', display: 'swap' });
const telugu = Noto_Sans_Telugu({
  subsets: ['telugu'],
  variable: '--font-telugu',
  display: 'swap',
});

export const metadata: Metadata = {
  title: { default: 'Codify Voice', template: '%s · Codify Voice' },
  description: 'Multilingual AI voice agents for Indian businesses, in Telugu and English.',
  applicationName: 'Codify Voice',
  robots: { index: false, follow: false },
};

export const viewport: Viewport = {
  width: 'device-width',
  initialScale: 1,
  colorScheme: 'light',
  themeColor: '#F3F0E8',
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en-IN" className={`${anek.variable} ${noto.variable} ${telugu.variable}`}>
      <body>
        <a className="skip" href="#main">
          Skip to content
        </a>
        {children}
      </body>
    </html>
  );
}
