import { issueOAuthBearer, OAuthBackendUnavailableError, signingKeyUsable, verifyOAuthBearer } from './oauth-bearer';
function assert(ok: unknown, reason: string): asserts ok { if (!ok) throw new Error(reason); }
export async function testOAuthBearer() {
 const now=1795340000, secret='x'.repeat(48);
 const opts={issuer:'https://issuer.example',audience:'consensus-mcp',subject:'owner-1',
  clientId:'client-1',scopes:['consensus.read'] as const,nowSeconds:now,secret};
 const token=await issueOAuthBearer(opts);
 assert(token,'token minted');
 const expected={issuer:opts.issuer,audience:opts.audience,nowSeconds:now,secret,isRevoked:async()=>false};
 const claims=await verifyOAuthBearer(token,expected);
 assert(claims?.sub==='owner-1','valid signature and claims');
 assert(claims?.scope==='consensus.read','scope retained');
 assert(claims?.exp===now+600,'short expiration');
 assert(!(await verifyOAuthBearer(token,{...expected,nowSeconds:now+600})),'expiration enforced');
 assert(!(await verifyOAuthBearer(token,{...expected,audience:'other'})),'audience enforced');
 assert(!(await verifyOAuthBearer(token,{...expected,issuer:'https://other.example'})),'issuer enforced');
 assert(!(await verifyOAuthBearer(token,{...expected,secret:'y'.repeat(48)})),'wrong signing key rejected');
 assert(!(await verifyOAuthBearer(token,{...expected,isRevoked:async()=>true})),'revoked token rejected');
 // Outage vs invalid: both deny, but an outage must be distinguishable (503 retry), never a plain null (401 re-login).
 let outage: unknown=null;
 try { await verifyOAuthBearer(token,{...expected,isRevoked:async()=>{throw new Error('storage down')}}); } catch(e){ outage=e; }
 assert(outage instanceof OAuthBackendUnavailableError,'revocation lookup outage is reported as backend failure, not as invalid token');
 assert(!String((outage as Error).message).includes('storage down'),'backend failure carries no internal detail');
 // A different final base64url character can decode to the same last byte.
 // The verifier must reject noncanonical pad bits, not only changed HMAC bytes.
 const alphabet='ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
 const encoded=token!.split('.');
 const final=encoded[2].slice(-1);
 const idx=alphabet.indexOf(final);
 const variant=alphabet[(idx & ~3) | ((idx+1)&3)];
 {
   assert(idx>=0 && variant!==final,'noncanonical test vector generated');
   assert(!(await verifyOAuthBearer(encoded[0]+'.'+encoded[1]+'.'+encoded[2].slice(0,-1)+variant,expected)),
     'noncanonical signature rejected');
 }
 assert(!(await verifyOAuthBearer(encoded[0]+'.'+encoded[1]+'.'+(encoded[2][0]==='A'?'B':'A')+encoded[2].slice(1),expected)),'signature tampering rejected');
 assert(!(await issueOAuthBearer({...opts,secret:'short'})),'weak secret rejected');
 assert(!(await issueOAuthBearer({...opts,scopes:['unknown'] as never})),'invalid scope rejected');
 assert(!(await issueOAuthBearer({...opts,issuer:'http://issuer.example'})),'insecure issuer rejected');
 // ---- #252 P0: backend failure (503) vs invalid token (401), for BOTH lookups ----
 const GID='0b1c7a52-3f1d-4a0e-9a53-2f6c0d5b7e11';
 const grantToken=await issueOAuthBearer({...opts,grantId:GID});
 assert(grantToken,'grant-bound token minted');
 const live={...expected,isGrantDead:async()=>false,requireGrant:true};
 assert((await verifyOAuthBearer(grantToken,live))?.gid===GID,'grant-bound token verifies when both lookups answer');
 assert((await verifyOAuthBearer(grantToken,{...live,isGrantDead:async()=>true}))===null,'dead grant is a plain invalid token (null)');
 assert((await verifyOAuthBearer(grantToken,{...live,isRevoked:async()=>true}))===null,'revoked jti is a plain invalid token (null)');
 let grantOutage: unknown=null;
 try { await verifyOAuthBearer(grantToken,{...live,isGrantDead:async()=>{throw new Error('grant store down')}}); } catch(e){ grantOutage=e; }
 assert(grantOutage instanceof OAuthBackendUnavailableError,'grant lookup outage is reported as backend failure');
 // Neither lookup may be reached (so an attacker cannot probe or trigger the backend) unless the token is already valid.
 let lookups=0;
 const counting={...live,isRevoked:async()=>{lookups++;throw new Error('must not be called')},isGrantDead:async()=>{lookups++;throw new Error('must not be called')}};
 for (const bad of ['garbage','a.b.c',grantToken.slice(0,-3)+'AAA']) assert((await verifyOAuthBearer(bad,counting))===null,'malformed or forged token is null even while the backend is down');
 assert((await verifyOAuthBearer(grantToken,{...counting,nowSeconds:now+600}))===null,'expired token is null even while the backend is down');
 assert((await verifyOAuthBearer(grantToken,{...counting,audience:'other'}))===null,'wrong audience is null even while the backend is down');
 assert(lookups===0,'invalid tokens never reach the revocation or grant store');
 assert((await verifyOAuthBearer(token,{...expected,requireGrant:true,isRevoked:async()=>{throw new Error('down')}}))===null,'token without gid is rejected before any lookup when a grant is required');

 // ---- #252 P1: signing-secret rotation ----
 const OLD='o'.repeat(48), NEW='n'.repeat(48);
 const oldToken=await issueOAuthBearer({...opts,secret:OLD,grantId:GID});
 const newToken=await issueOAuthBearer({...opts,secret:NEW,grantId:GID});
 assert(oldToken&&newToken,'tokens minted with each key');
 const rot={...live,secret:NEW};
 assert((await verifyOAuthBearer(newToken,rot))!==null,'current key verifies');
 assert((await verifyOAuthBearer(oldToken,rot))===null,'old key is rejected once no previous secret is configured (reconnect procedure)');
 assert((await verifyOAuthBearer(oldToken,{...rot,previousSecrets:[OLD]}))!==null,'old-key token still verifies inside the rotation window');
 assert((await verifyOAuthBearer(newToken,{...rot,previousSecrets:[OLD]}))!==null,'new-key token verifies with a previous secret configured');
 assert((await verifyOAuthBearer(oldToken,{...rot,previousSecrets:['q'.repeat(48)]}))===null,'an unrelated previous secret never authorizes');
 assert((await verifyOAuthBearer(oldToken,{...rot,previousSecrets:['short']}))===null,'a malformed previous secret is ignored, not trusted');
 assert((await verifyOAuthBearer(oldToken,{...rot,previousSecrets:[OLD],isGrantDead:async()=>true}))===null,'a previous key does not bypass grant revocation');
 assert((await verifyOAuthBearer(oldToken,{...rot,previousSecrets:[OLD],isRevoked:async()=>true}))===null,'a previous key does not bypass jti revocation');
 const viaPrevOnly=await issueOAuthBearer({...opts,secret:NEW,grantId:GID});
 assert((await verifyOAuthBearer(viaPrevOnly,{...live,secret:OLD,previousSecrets:[NEW]}))!==null,'issuing always uses the current key (verifiable by it alone)');
 assert(!(await verifyOAuthBearer(viaPrevOnly,{...live,secret:OLD})),'a token minted with the current key is not valid under the old key alone');
 assert((await verifyOAuthBearer(oldToken,{...rot,secret:'short',previousSecrets:[OLD]}))===null,'weak CURRENT secret fails closed even if a previous secret matches');

 // ---- #252 P2: signing preflight and revoke-with-expired-token support ----
 assert(await signingKeyUsable('x'.repeat(32))&&!(await signingKeyUsable('short'))&&!(await signingKeyUsable(undefined)),'signing preflight');
 const expiredLater={...rot,nowSeconds:now+601};
 assert((await verifyOAuthBearer(newToken,expiredLater))===null,'expired token rejected by default');
 assert((await verifyOAuthBearer(newToken,{...expiredLater,ignoreExpiry:true}))?.gid===GID,'ignoreExpiry (revocation only) accepts a correctly signed expired token');
 assert((await verifyOAuthBearer(newToken.slice(0,-3)+'AAA',{...expiredLater,ignoreExpiry:true}))===null,'ignoreExpiry still requires a valid signature');
 assert((await verifyOAuthBearer(newToken,{...expiredLater,ignoreExpiry:true,audience:'other'}))===null,'ignoreExpiry still requires the right audience');
 return 'OAuth signed bearer 45 checks passed';
}
