import { Request, Response, NextFunction } from "express";
import { asyncHandler } from "../utils/asyncHandler.js";
import { prisma } from "../lib/prisma.js";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { cookieOptions, issueTokens } from "../helpers/cookie.helper.js";

const GOOGLE_ISSUER = "https://accounts.google.com";
const GOOGLE_STATE_COOKIE = "google_oauth_state";

const clientUrl = () => process.env.BASE_URL_CLIENT?.replace(/\/$/, "");

const redirectOAuthError = (res: Response, code: string) => {
  const baseUrl = clientUrl();
  if (!baseUrl) {
    return res.status(500).json({
      success: false,
      status: 500,
      code: "GOOGLE_OAUTH_NOT_CONFIGURED",
      message: "Google sign-in is not configured.",
    });
  }

  return res.redirect(
    `${baseUrl}/sign-in?google_error=${encodeURIComponent(code)}`,
  );
};

// step 1 - redirecting user to google
export const googleLoginController = asyncHandler(
  async (req: Request, res: Response, next: NextFunction) => {
    const { AUTH_GOOGLE_ID, GOOGLE_REDIRECT_URI } = process.env;
    if (!AUTH_GOOGLE_ID || !GOOGLE_REDIRECT_URI || !clientUrl()) {
      return redirectOAuthError(res, "not_configured");
    }

    const state = randomBytes(32).toString("hex");
    res.cookie(GOOGLE_STATE_COOKIE, state, cookieOptions(10 * 60 * 1000));

    const params = new URLSearchParams({
      client_id: AUTH_GOOGLE_ID,
      redirect_uri: GOOGLE_REDIRECT_URI,
      response_type: "code",
      scope: "openid email profile",
      state,
    });

    return res.redirect(
      `https://accounts.google.com/o/oauth2/v2/auth?${params}`,
    );
  },
);

// step 2 - google redirects back with code
export const googleCallbackController = asyncHandler(
  async (req: Request, res: Response, next: NextFunction) => {
    const { code, state, error } = req.query;
    const expectedState = req.cookies?.[GOOGLE_STATE_COOKIE];
    res.clearCookie(GOOGLE_STATE_COOKIE, cookieOptions(0));

    if (error) {
      return redirectOAuthError(res, "cancelled");
    }

    const receivedState = typeof state === "string" ? state : "";
    const receivedStateBuffer = Buffer.from(receivedState);
    const expectedStateBuffer = Buffer.from(
      typeof expectedState === "string" ? expectedState : "",
    );
    const stateMatches =
      typeof expectedState === "string" &&
      receivedStateBuffer.length === expectedStateBuffer.length &&
      timingSafeEqual(receivedStateBuffer, expectedStateBuffer);

    if (!stateMatches) {
      return redirectOAuthError(res, "invalid_state");
    }

    if (typeof code !== "string" || !code) {
      return redirectOAuthError(res, "missing_code");
    }

    const { AUTH_GOOGLE_ID, AUTH_GOOGLE_SECRET, GOOGLE_REDIRECT_URI } =
      process.env;
    if (
      !AUTH_GOOGLE_ID ||
      !AUTH_GOOGLE_SECRET ||
      !GOOGLE_REDIRECT_URI ||
      !clientUrl()
    ) {
      return redirectOAuthError(res, "not_configured");
    }

    // exchange code for Google access token
    const tokenRes = await fetch("https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        code,
        client_id: AUTH_GOOGLE_ID,
        client_secret: AUTH_GOOGLE_SECRET,
        redirect_uri: GOOGLE_REDIRECT_URI,
        grant_type: "authorization_code",
      }),
    });

    const tokenData = await tokenRes.json();

    if (!tokenRes.ok || !tokenData.access_token) {
      return redirectOAuthError(res, "token_exchange_failed");
    }

    // fetch user profile
    const profileRes = await fetch(
      "https://www.googleapis.com/oauth2/v3/userinfo",
      {
        headers: { Authorization: `Bearer ${tokenData.access_token}` },
      },
    );

    const profile = await profileRes.json();

    if (
      !profileRes.ok ||
      !profile.sub ||
      !profile.email ||
      profile.email_verified !== true
    ) {
      return redirectOAuthError(res, "verified_email_required");
    }

    const email = String(profile.email).trim().toLowerCase();

    const existingCredential = await prisma.federatedCredential.findUnique({
      where: {
        provider_subject: {
          provider: GOOGLE_ISSUER,
          subject: profile.sub,
        },
      },
      include: { user: true },
    });

    let user;

    if (!existingCredential) {
      const existingUser = await prisma.user.findFirst({
        where: { email: { equals: email, mode: "insensitive" } },
      });

      if (existingUser) {
        user = await prisma.user.update({
          where: { id: existingUser.id },
          data: {
            emailVerified: true,
            image: existingUser.image ?? profile.picture ?? null,
            firstName: existingUser.firstName ?? profile.given_name ?? null,
            lastName: existingUser.lastName ?? profile.family_name ?? null,
            federatedCredentials: {
              create: {
                provider: GOOGLE_ISSUER,
                subject: profile.sub,
              },
            },
          },
        });
      } else {
        user = await prisma.user.create({
          data: {
            firstName: profile.given_name ?? null,
            lastName: profile.family_name ?? null,
            email,
            image: profile.picture ?? null,
            emailVerified: true,
            password: null,
            federatedCredentials: {
              create: {
                provider: GOOGLE_ISSUER,
                subject: profile.sub,
              },
            },
          },
        });
      }
    } else {
      user = existingCredential.user;
    }

    if (!user?.email) {
      return redirectOAuthError(res, "account_unavailable");
    }

    const baseUrl = clientUrl();
    if (!baseUrl) return redirectOAuthError(res, "not_configured");
    await issueTokens(res, user.id, user.email);
    return res.redirect(baseUrl);
  },
);
