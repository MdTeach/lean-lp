/** @type {import('next').NextConfig} */
export default {
  serverExternalPackages: ['@hashgraph/sdk'],
  outputFileTracingIncludes: { '/**': ['./evidence/**/*', './config/**/*'] },
};
