import { defineConfig, type ProxyOptions } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import { fileURLToPath, URL } from 'node:url'

const siteOrigin = 'https://rcfito.paxxa.chatgpt.site'
const privateDirectories = ['.artifacts', '.sites-runtime'].map(directory =>
  `${fileURLToPath(new URL(`./${directory}/`, import.meta.url)).replaceAll('\\', '/')}**`,
)
const proxy = (): Record<string, ProxyOptions> => ({
  '/supabase': { target: 'http://192.168.20.13:5401', changeOrigin: true, rewrite: path => path.replace(/^\/supabase/, ''), configure: server => { server.on('proxyReq', request => { request.setHeader('Origin', siteOrigin); request.removeHeader('Cookie') }) } },
  '^/api/(?:application-(?:draft|chat|query|transcription)|ai-settings(?:/test)?)$': { target: siteOrigin, changeOrigin: true, configure: server => { server.on('proxyReq', request => { request.setHeader('Origin', siteOrigin); request.removeHeader('Cookie') }) } },
})
export default defineConfig({ envDir: false, plugins: [react(), tailwindcss()], resolve: { alias: { '@': fileURLToPath(new URL('./src', import.meta.url)) } }, server: { proxy: proxy(), fs: { deny: ['**/.env', '**/.env.*', '**/*.{crt,pem}', '**/.git/**', ...privateDirectories] }, watch: { ignored: privateDirectories } }, preview: { proxy: proxy() }, build: { outDir: 'dist' } })
