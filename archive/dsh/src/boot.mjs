const { runServerMain, handleFatalStartupError } = await import('./server.mjs');
runServerMain().catch(handleFatalStartupError);
