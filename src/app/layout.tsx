import type { ReactNode } from "react";
import "./globals.css";

export const metadata = { title: "Back in stock" };

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body>
        <main>{children}</main>
      </body>
    </html>
  );
}
