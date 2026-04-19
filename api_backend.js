// =============================================================
// BioGenius AI — Backend Completo (Vercel Serverless)
// Arquivo: api/index.js
// Deploy: vercel.com (gratuito)
// =============================================================

import Anthropic from "@anthropic-ai/sdk";
import Stripe from "stripe";

const anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
const stripe = new Stripe(process.env.STRIPE_SECRET_KEY);

// Banco de dados simples com Vercel KV (ou substitua por Supabase/PlanetScale)
// npm install @vercel/kv
import { kv } from "@vercel/kv";

export default async function handler(req, res) {
  // CORS
  res.setHeader("Access-Control-Allow-Origin", process.env.FRONTEND_URL || "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
  if (req.method === "OPTIONS") return res.status(200).end();

  const { pathname } = new URL(req.url, `http://${req.headers.host}`);

  // =================== ROTAS ===================

  // POST /api/auth/signup
  if (pathname === "/api/auth/signup" && req.method === "POST") {
    return handleSignup(req, res);
  }

  // POST /api/auth/login
  if (pathname === "/api/auth/login" && req.method === "POST") {
    return handleLogin(req, res);
  }

  // POST /api/generate  ← IA aqui, chave SEGURA no servidor
  if (pathname === "/api/generate" && req.method === "POST") {
    return handleGenerate(req, res);
  }

  // POST /api/subscribe  ← Stripe aqui
  if (pathname === "/api/subscribe" && req.method === "POST") {
    return handleSubscribe(req, res);
  }

  // POST /api/webhook  ← Stripe Webhooks
  if (pathname === "/api/webhook" && req.method === "POST") {
    return handleWebhook(req, res);
  }

  // GET /api/user
  if (pathname === "/api/user" && req.method === "GET") {
    return handleGetUser(req, res);
  }

  return res.status(404).json({ error: "Rota não encontrada" });
}

// ==============================================
// CADASTRO
// ==============================================
async function handleSignup(req, res) {
  try {
    const { name, email, password } = req.body;
    if (!name || !email || !password) {
      return res.status(400).json({ error: "Dados incompletos" });
    }

    const existing = await kv.get(`user:${email}`);
    if (existing) return res.status(409).json({ error: "E-mail já cadastrado" });

    const bcrypt = await import("bcryptjs");
    const hash = await bcrypt.hash(password, 10);
    const userId = crypto.randomUUID();

    const user = {
      id: userId,
      name,
      email,
      passwordHash: hash,
      plan: "free",
      usesLeft: 3,
      usesResetAt: getNextMonthReset(),
      createdAt: new Date().toISOString(),
    };

    await kv.set(`user:${email}`, user);
    await kv.set(`userId:${userId}`, email);

    const token = generateToken(userId, email);
    return res.json({
      token,
      user: { id: userId, name, email, plan: "free", usesLeft: 3 },
    });
  } catch (e) {
    console.error(e);
    return res.status(500).json({ error: "Erro interno" });
  }
}

// ==============================================
// LOGIN
// ==============================================
async function handleLogin(req, res) {
  try {
    const { email, password } = req.body;
    const user = await kv.get(`user:${email}`);
    if (!user) return res.status(401).json({ error: "Credenciais inválidas" });

    const bcrypt = await import("bcryptjs");
    const valid = await bcrypt.compare(password, user.passwordHash);
    if (!valid) return res.status(401).json({ error: "Credenciais inválidas" });

    const token = generateToken(user.id, user.email);
    return res.json({
      token,
      user: {
        id: user.id,
        name: user.name,
        email: user.email,
        plan: user.plan,
        usesLeft: user.usesLeft,
      },
    });
  } catch (e) {
    return res.status(500).json({ error: "Erro interno" });
  }
}

// ==============================================
// GERAR BIO COM IA (chave Anthropic SEGURA)
// ==============================================
async function handleGenerate(req, res) {
  try {
    const user = await authMiddleware(req);
    if (!user) return res.status(401).json({ error: "Não autorizado" });

    // Verificar limite para plano gratuito
    if (user.plan === "free") {
      if (user.usesLeft <= 0) {
        return res
          .status(403)
          .json({ error: "Limite atingido", upgrade: true });
      }
      // Decrementar uso
      user.usesLeft--;
      await kv.set(`user:${user.email}`, user);
    }

    const { name, job, skills, platform, tone, isPro } = req.body;
    if (!name || !job)
      return res.status(400).json({ error: "Nome e profissão obrigatórios" });

    const proUser = user.plan === "pro" || user.plan === "business";

    const message = await anthropic.messages.create({
      model: "claude-sonnet-4-20250514",
      max_tokens: proUser ? 1500 : 600,
      messages: [
        {
          role: "user",
          content: `Você é especialista em copywriting e marca pessoal. Crie uma bio profissional.

Nome: ${name}
Profissão: ${job}
Habilidades: ${skills || "não informadas"}
Plataforma: ${platform}
Tom: ${tone || "profissional"}
${proUser ? 'Gere 3 variações separadas por "---". Cada uma com abordagem diferente.' : "Gere 1 bio concisa, máximo 3 parágrafos."}

Escreva APENAS a bio, sem explicações. Português brasileiro.`,
        },
      ],
    });

    return res.json({
      bio: message.content[0].text,
      usesLeft: proUser ? null : user.usesLeft,
    });
  } catch (e) {
    console.error(e);
    return res.status(500).json({ error: "Erro ao gerar bio" });
  }
}

// ==============================================
// CRIAR ASSINATURA STRIPE
// ==============================================
async function handleSubscribe(req, res) {
  try {
    const user = await authMiddleware(req);
    if (!user) return res.status(401).json({ error: "Não autorizado" });

    const { paymentMethodId, priceId } = req.body;

    // Criar ou recuperar customer no Stripe
    let customerId = user.stripeCustomerId;
    if (!customerId) {
      const customer = await stripe.customers.create({
        email: user.email,
        name: user.name,
        payment_method: paymentMethodId,
        invoice_settings: { default_payment_method: paymentMethodId },
      });
      customerId = customer.id;
      user.stripeCustomerId = customerId;
      await kv.set(`user:${user.email}`, user);
    }

    // Criar assinatura
    const subscription = await stripe.subscriptions.create({
      customer: customerId,
      items: [{ price: priceId }],
      payment_settings: {
        payment_method_types: ["card"],
        save_default_payment_method: "on_subscription",
      },
      expand: ["latest_invoice.payment_intent"],
    });

    return res.json({
      subscriptionId: subscription.id,
      status: subscription.status,
      clientSecret:
        subscription.latest_invoice.payment_intent?.client_secret || null,
    });
  } catch (e) {
    console.error(e);
    return res.status(500).json({ error: e.message });
  }
}

// ==============================================
// STRIPE WEBHOOK — atualiza plano automaticamente
// ==============================================
async function handleWebhook(req, res) {
  const sig = req.headers["stripe-signature"];
  let event;

  try {
    event = stripe.webhooks.constructEvent(
      req.body,
      sig,
      process.env.STRIPE_WEBHOOK_SECRET
    );
  } catch (e) {
    return res.status(400).json({ error: "Webhook inválido" });
  }

  switch (event.type) {
    case "customer.subscription.created":
    case "customer.subscription.updated": {
      const sub = event.data.object;
      await updateUserPlan(sub.customer, sub.status === "active");
      break;
    }
    case "customer.subscription.deleted": {
      const sub = event.data.object;
      await updateUserPlan(sub.customer, false);
      break;
    }
    case "invoice.payment_failed": {
      // Notificar usuário (email via Resend/SendGrid)
      console.log("Pagamento falhou:", event.data.object.customer);
      break;
    }
  }

  return res.json({ received: true });
}

async function updateUserPlan(customerId, isActive) {
  // Buscar usuário pelo customerId
  const keys = await kv.keys("user:*");
  for (const key of keys) {
    const user = await kv.get(key);
    if (user?.stripeCustomerId === customerId) {
      // Verificar qual plano (Pro ou Business) pelo price
      const subs = await stripe.subscriptions.list({
        customer: customerId,
        status: "active",
      });
      if (isActive && subs.data.length > 0) {
        const priceId = subs.data[0].items.data[0].price.id;
        user.plan =
          priceId === process.env.PRICE_BIZ_ID ? "business" : "pro";
      } else {
        user.plan = "free";
        user.usesLeft = 3;
      }
      await kv.set(key, user);
      break;
    }
  }
}

// ==============================================
// GET USER
// ==============================================
async function handleGetUser(req, res) {
  const user = await authMiddleware(req);
  if (!user) return res.status(401).json({ error: "Não autorizado" });
  return res.json({
    id: user.id,
    name: user.name,
    email: user.email,
    plan: user.plan,
    usesLeft: user.usesLeft,
  });
}

// ==============================================
// UTILS
// ==============================================
function generateToken(userId, email) {
  // Em produção: use jsonwebtoken com JWT_SECRET
  const payload = { userId, email, exp: Date.now() + 30 * 24 * 60 * 60 * 1000 };
  return Buffer.from(JSON.stringify(payload)).toString("base64");
}

async function authMiddleware(req) {
  try {
    const auth = req.headers.authorization;
    if (!auth?.startsWith("Bearer ")) return null;
    const token = auth.slice(7);
    const payload = JSON.parse(Buffer.from(token, "base64").toString());
    if (payload.exp < Date.now()) return null;
    const email = await kv.get(`userId:${payload.userId}`);
    if (!email) return null;
    return await kv.get(`user:${email}`);
  } catch {
    return null;
  }
}

function getNextMonthReset() {
  const d = new Date();
  d.setMonth(d.getMonth() + 1, 1);
  d.setHours(0, 0, 0, 0);
  return d.toISOString();
}
