import type { Metadata } from 'next';
import './globals.css';

export const runtime = 'nodejs';

export const metadata: Metadata = {
  title: '智序工坊｜面向离散制造企业的订单协同与生产排程信息系统',
  description: '单车间订单工序维护、EDD最早完工确定性排程与单级草案审核工作台',
};

export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return (
    <html lang="zh-CN" data-scroll-behavior="smooth">
      <body>{children}</body>
    </html>
  );
}
