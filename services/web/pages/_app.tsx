import { CssBaseline, ThemeProvider, createTheme } from '@mui/material';
import type { AppProps } from 'next/app';
import Head from 'next/head';
import 'leaflet/dist/leaflet.css';
import { AlarmProvider } from '../lib/alarms';
import { AuthProvider } from '../lib/auth';

const theme = createTheme({
  palette: { mode: 'light', background: { default: '#f4f5f7' } },
  typography: { fontFamily: 'system-ui, "Segoe UI", Roboto, Arial, sans-serif' },
});

export default function App({ Component, pageProps }: AppProps) {
  return (
    <ThemeProvider theme={theme}>
      <Head>
        <link rel="icon" href="/favicon.svg" type="image/svg+xml" />
      </Head>
      <CssBaseline />
      <AuthProvider>
        <AlarmProvider>
          <Component {...pageProps} />
        </AlarmProvider>
      </AuthProvider>
    </ThemeProvider>
  );
}
