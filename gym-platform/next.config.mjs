/** @type {import('next').NextConfig} */
const nextConfig = {
  reactStrictMode: true,
  poweredByHeader: false,
  // CSV uploads (member import, Zen Planner billing exports) go through server actions.
  experimental: { serverActions: { bodySizeLimit: "6mb" } },
};
export default nextConfig;
