import type { Metadata, Viewport } from "next";
import { Archivo } from "next/font/google";
import "./globals.css";

const archivo = Archivo({
  subsets: ["latin"],
  variable: "--font-archivo",
  axes: ["wdth"],
  display: "swap",
});

export const metadata: Metadata = {
  title: "ArchSketch: system design simulator",
  description:
    "Sketch a distributed system, push traffic through it and watch bottlenecks form. Capacity planning, chaos testing, cost estimates and an architecture critic in the browser.",
};

export const viewport: Viewport = {
  themeColor: "#0d1826",
};

export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return (
    <html lang="en" className={archivo.variable}>
      <body className="antialiased">{children}</body>
    </html>
  );
}
