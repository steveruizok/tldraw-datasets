import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

export default defineConfig({
	root: __dirname,
	plugins: [react()],
	server: {
		port: 5179,
		strictPort: true,
		host: '127.0.0.1',
		// Proxy tldraw user assets so toImage() can inline them without CORS errors.
		proxy: {
			'/tldrawusercontent': {
				target: 'https://tldrawusercontent.com',
				changeOrigin: true,
				secure: true,
				rewrite: (p) => p.replace(/^\/tldrawusercontent/, ''),
			},
		},
	},
	build: { outDir: 'dist' },
})
