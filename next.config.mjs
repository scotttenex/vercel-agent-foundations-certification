import { withWorkflow } from "workflow/next";

/** @type {import('next').NextConfig} */
const nextConfig = {
  serverExternalPackages: ["@vercel/oidc"],
  outputFileTracingIncludes: {
    "/api/admin/**": ["./lib/admin-analysis-helper.mjs"],
    "/.well-known/workflow/**": ["./lib/admin-analysis-helper.mjs"],
  },
  images: {
    remotePatterns: [
      {
        protocol: "https",
        hostname: "**.public.blob.vercel-storage.com",
      },
      {
        protocol: "https",
        hostname: "**.vercel-storage.com",
      },
    ],
  },
};

export default withWorkflow(nextConfig);
