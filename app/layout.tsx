import type { ReactNode } from 'react';
import './globals.css';

export const metadata = {
  title: 'lean-lp',
  description: 'Turns an issuer liquidity target into a verified SaucerSwap V2 position on Hedera testnet.',
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
