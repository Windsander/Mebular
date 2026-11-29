import { createContext } from './fixtures/context.js';
const ctx = await createContext();
try {
 const payload = { sessionId: ctx.fixture.pairingSessionId, secret: ctx.fixture.pairingSecret, controller: { id: ctx.controller.id, signPublicKey: ctx.controller.sign.publicKey, encPublicKey: ctx.controller.enc.publicKey, platform:'ios', name:'Test', appVersion:'0.4.0', protocolVersion:1 } };
 await ctx.send({kind:'pair.request', payload, seq:1});
 const req:any = ctx.fixture.requests.find(r=>r.path==='/admin/api/controllers/grant')!.body;
 const v = await (ctx.fixture as any).verifyControllerProof(req.controllerProof, req.controller, req.sessionId);
 console.log('method verify', v);
} finally { await ctx.close(); }
