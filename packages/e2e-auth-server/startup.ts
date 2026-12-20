import setup from './auth-server';

const closeServer = await setup();

process.on('exit', () => {
  closeServer();
  console.log('[e2e-auth-server] stopped');
});
