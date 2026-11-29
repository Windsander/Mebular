import { registerRootComponent } from 'expo';

import App from './src/App';
import { createNtfyAppTransport } from './src/services/ntfy-transport';
import { registerTransportFactory } from './src/services/transport';

registerTransportFactory(createNtfyAppTransport);
registerRootComponent(App);
