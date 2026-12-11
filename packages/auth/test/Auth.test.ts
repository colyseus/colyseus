import assert from "assert";
import http from "http";
import crypto from "crypto";
import * as httpie from "httpie";
import { JWT, auth, Hash, type JwtPayload, } from "../src/index.ts";
import express from "express";

const TEST_PORT = 8888;

function get(segments: string, opts: Partial<httpie.Options> = undefined) {
  return httpie.get(`http://localhost:${TEST_PORT}${segments}`, opts);
}
function post(segments: string, opts: Partial<httpie.Options> = undefined) {
  return httpie.post(`http://localhost:${TEST_PORT}${segments}`, opts);
}

const passwordPlainText = "123456";

// JWT Secret for testing
// JWT.options.verify.algorithms = ['HS512'];
JWT.settings.secret = "@%^&";

describe("Auth", () => {

  let app: ReturnType<typeof express>;
  let server: http.Server;
  let fakedb: any = {};
  let onRegisterOptions: any;

  beforeEach(async () => {
    app = express();
    app.use(auth.prefix, auth.routes({

      onRegisterWithEmailAndPassword: async (email: string, password: string, options: any) => {
        fakedb[email] = password;
        onRegisterOptions = options;
        return { id: 100, email };
      },

      onFindUserByEmail: async (email: string) => {
        if (fakedb[email] !== undefined) {
          return { id: 100, email, password: fakedb[email] };
        } else {
          return null;
        }
      },

      // onGenerateToken
    }));
    app.get("/unprotected_route", (req, res) => res.json({ ok: true }));
    app.get("/protected_route", auth.middleware(), (req, res) => res.json({ ok: true }));

    fakedb = {}; // reset fakedb
    onRegisterOptions = undefined; // reset onRegisterOptions

    return new Promise<void>((resolve) => {
      server = app.listen(TEST_PORT, () => resolve());
    })
  });
  afterEach(() => server.close());

  describe("anonymous", () => {
    it("should allow to sign-in as 'anonymous'", async () => {
      const signIn = await post("/auth/anonymous");
      assert.ok(signIn.data.user);
      assert.ok(signIn.data.user.anonymousId);
      assert.ok(signIn.data.user.anonymous);
      assert.ok(signIn.data.token);
    });
  });

  describe("single-purpose tokens", () => {
    it("rejects a session token as a reset or confirm-email token", async () => {
      let called = false;
      auth.settings.onResetPassword = async () => { called = true; return true; };
      auth.settings.onEmailConfirmed = async () => { called = true; };

      const signIn = await post("/auth/anonymous", {
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ options: { email: "x@y.z" } }),
      });
      const token = signIn.data.token;

      const reset = await post("/auth/reset-password", {
        redirect: false,
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: `token=${token}&password=newpass1`,
      });
      const confirm = await get(`/auth/confirm-email?token=${token}`, { redirect: false });

      auth.settings.onResetPassword = undefined;
      auth.settings.onEmailConfirmed = undefined;

      assert.match(reset.headers.location, /error=/);
      assert.match(confirm.headers.location, /error=/);
      assert.strictEqual(called, false);
    });

    it("ignores an upgradingToken sent in the body", async () => {
      await post("/auth/register", {
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: "body@upgrade.io", password: passwordPlainText, options: { upgradingToken: { id: 1 }, extra: 1 } }),
      });
      assert.strictEqual(onRegisterOptions.upgradingToken, undefined);
      assert.strictEqual(onRegisterOptions.extra, 1);
    });

    it("escapes the token in the reset-password form", async () => {
      const form = await get(`/auth/reset-password?token=${encodeURIComponent('"><script>alert(1)</script>')}`);
      assert.ok(!form.data.includes("<script>alert(1)"));
    });

    it("accepts its own reset token", async () => {
      let resetEmail: string;
      auth.settings.onResetPassword = async (email) => { resetEmail = email; return true; };

      const token = await JWT.signFor("reset-password", { email: "x@y.z" }, { expiresIn: "5m" });
      const reset = await post("/auth/reset-password", {
        redirect: false,
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: `token=${token}&password=newpass1`,
      });
      auth.settings.onResetPassword = undefined;

      assert.match(reset.headers.location, /success=/);
      assert.strictEqual(resetEmail, "x@y.z");
    });
  });

  describe("email/password", () => {
    it("onRegister: should allow to register", async () => {
      const register = await post("/auth/register", {
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          email: "endel@colyseus.io",
          password: passwordPlainText
        }),
      });

      assert.deepStrictEqual({ ["endel@colyseus.io"]: await Hash.make(passwordPlainText) }, fakedb);
      assert.deepStrictEqual({ id: 100, email: "endel@colyseus.io", }, register.data.user);

      const token: any = await JWT.verify(register.data.token);
      assert.strictEqual(register.data.user.id, token.id);
      assert.strictEqual(register.data.user.email, token.email);
    });

    it("onRegister: should allow to upgrade token", async () => {
      const register = await post("/auth/register", {
        headers: {
          "Content-Type": "application/json",
          "Authorization": `Bearer ${await JWT.sign({ id: 50, name: "Anonymous" })}`
        },
        body: JSON.stringify({
          email: "endel@colyseus.io",
          password: passwordPlainText
        }),
      });

      assert.strictEqual(onRegisterOptions.upgradingToken.id, 50);
      assert.strictEqual(onRegisterOptions.upgradingToken.name, "Anonymous");

      assert.deepStrictEqual({ ["endel@colyseus.io"]: await Hash.make(passwordPlainText) }, fakedb);
      assert.deepStrictEqual({ id: 100, email: "endel@colyseus.io", }, register.data.user);

      const token: any = await JWT.verify(register.data.token);
      assert.strictEqual(register.data.user.id, token.id);
      assert.strictEqual(register.data.user.email, token.email);
    });

    it("onLogin: should allow to login", async () => {
      // create fake db entry
      fakedb["endel@colyseus.io"] = await Hash.make(passwordPlainText);

      assert.rejects(async () => {
        await post("/auth/login", {
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            email: "endel@colyseus.io",
            password: "badpassword"
          }),
        });
      });

      const loginSuccess = await post("/auth/login", {
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          email: "endel@colyseus.io",
          password: passwordPlainText
        }),
      });

      assert.deepStrictEqual({ id: 100, email: "endel@colyseus.io", }, loginSuccess.data.user);

      const token: any = await JWT.verify(loginSuccess.data.token);
      assert.strictEqual(loginSuccess.data.user.id, token.id);
      assert.strictEqual(loginSuccess.data.user.email, token.email);
    });
  });

  describe("JWT", () => {
    it("should sign and verify token", async () => {
      const data = { id: 1, name: "Jake Badlands", email: "jake@badlands.io" }
      const token = await JWT.sign(data);

      const verify = await JWT.verify(token) as JwtPayload;
      delete verify.iat;

      assert.deepEqual(data, verify);
    });
  });

  describe("Hash", () => {
    it("should allow to use different hashing algorithms", async () => {
      Hash.algorithm = "sha1";
      assert.strictEqual(await Hash.make("123456"), crypto.createHash("sha1").update("123456" + "## SALT ##").digest("hex"));

      // revert to default algorithm
      Hash.algorithm = "scrypt";
    });
  })

});