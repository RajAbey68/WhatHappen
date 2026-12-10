/** @type {import('next').NextConfig} */
const nextConfig = {
  images: {
    domains: [
      'localhost',
      'pomgvxdokjmxyfbgazls.supabase.co',
      'storage.googleapis.com',
      'whathappen-116263110764.europe-west1.run.app',
    ],
  },
  env: {
    CUSTOM_KEY: process.env.CUSTOM_KEY,
  },
  // Type errors must fail the build. A missing client binding previously shipped
  // because this was true (production: "MAX_IMPORT_MESSAGES is not defined").
  typescript: {
    ignoreBuildErrors: false,
  },
  eslint: {
    ignoreDuringBuilds: true,
  },
  async headers() {
    return [
      {
        // Never cache HTML documents for a year: stale HTML references old
        // hashed JS chunks after every deploy. Static assets stay immutable.
        source: '/((?!_next/static|_next/image|favicon.ico).*)',
        headers: [
          { key: 'Cache-Control', value: 'no-store, must-revalidate' },
        ],
      },
    ]
  },
  // Allow large file uploads via Server Actions / API routes
  experimental: {
    serverComponentsExternalPackages: ['pdfkit'],
    serverActions: {
      bodySizeLimit: '500mb',
    },
  },
}

export default nextConfig
