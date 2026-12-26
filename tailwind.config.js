/** @type {import('tailwindcss').Config} */
module.exports = {
  content: ['./src/index.html', './src/**/*.{vue,ts}'],
  theme: {
    extend: {
      colors: {
        ink: {
          50: '#f6f7f9',
          100: '#eceef2',
          200: '#d5d9e2',
          400: '#8b93a4',
          600: '#4a5262',
          800: '#232833',
          900: '#171a21',
          950: '#101218'
        },
        brand: {
          400: '#4aa8ff',
          500: '#2b8af0',
          600: '#1f6fd0'
        }
      },
      fontFamily: {
        sans: ['Inter', 'Segoe UI', 'Microsoft YaHei', 'sans-serif'],
        mono: ['Cascadia Mono', 'Consolas', 'monospace']
      }
    }
  },
  plugins: []
}
