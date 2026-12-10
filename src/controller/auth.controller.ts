import { Request, Response, NextFunction } from "express";
import { asyncHandler } from "../utils/asyncHandler.js";
import {
  decryptHashedPassowrd,
  passwordHash,
} from "../helpers/passwordHashing.js";
import { prisma } from "../lib/prisma.js";
import { signInSchema, userSchema } from "../lib/schema.js";
import { randomInt } from "node:crypto";
import jwt, { JwtPayload } from "jsonwebtoken";
import { EMAIL_JOBS, REFRESH_TOKEN_SECRET } from "../constants/constant.js";
import {
  cookieOptions,
  issueAccessToken,
  issueTokens,
} from "../helpers/cookie.helper.js";
import { emailQueue } from "../queue/email.queue.js";

const isProduction = process.env.NODE_ENV === "production";

export const signUpController = asyncHandler(
  async (req: Request, res: Response, next: NextFunction) => {
    const { formData, token, isAdmin } = req.body;
    const validatedData = userSchema.parse(formData);

    const hashedPassword = await passwordHash(validatedData?.password);

    const verificationToken = randomInt(100000, 1000000).toString();
    const tokenExpiryDate = new Date(Date.now() + 15 * 60 * 1000); //15 min

    if (token) {
      const ifUserExists = await prisma.invitation.findUnique({
        where: { email: validatedData?.email, token: token },
      });

      if (!ifUserExists) {
        return res?.status(400).json({
          success: false,
          status: 400,
          code: "INVALID_USER",
          message: "Invalid User.",
        });
      }

      const workspaceId = ifUserExists?.workspaceId;

      const user = await prisma.user.create({
        data: {
          firstName: validatedData?.firstName,
          lastName: validatedData?.lastName,
          email: ifUserExists.email,
          password: hashedPassword,
          emailVerified: true,
          verificationToken: null,
          tokenExpiry: null,
          workspaces: {
            create: {
              workspaceId: ifUserExists?.workspaceId,
              role: !isAdmin ? "MEMBER" : "ADMIN",
            },
          },
        },
      });

      await prisma.invitation.delete({
        where: { id: ifUserExists?.id },
      });

      return res.status(201).json({
        success: true,
        status: 201,
        code: "USER_REGISTERED",
        message: "User regisetred.",
        data: { email: user.email, invited: true, workspaceId },
      });
    } else {
      const email = validatedData.email.trim().toLowerCase();
      const existingUser = await prisma.user.findFirst({
        where: { email: { equals: email, mode: "insensitive" } },
      });

      if (existingUser?.emailVerified) {
        return res.status(409).json({
          success: false,
          status: 409,
          code: "USER_ALREADY_EXISTS",
          message:
            "An account already exists for this email. Please sign in instead.",
        });
      } else {
        const pendingUserData = {
          firstName: validatedData.firstName,
          lastName: validatedData.lastName,
          email,
          password: hashedPassword,
          tokenExpiry: tokenExpiryDate,
          emailVerified: false,
          verificationToken,
        };

        if (existingUser) {
          await prisma.user.update({
            where: { id: existingUser.id },
            data: pendingUserData,
          });
        } else {
          await prisma.user.create({
            data: pendingUserData,
          });
        }

        const data = {
          firstName: validatedData.firstName,
          email,
          verificationToken,
        };

        await emailQueue.add(EMAIL_JOBS.VERIFICATION, data);

        return res.status(200).json({
          success: true,
          status: 200,
          code: "OTP_SENT",
          message: "OTP sent to the registered email.",
          data: { email },
        });
      }
    }
  },
);

export const signInController = asyncHandler(
  async (req: Request, res: Response, next: NextFunction) => {
    const { email, password } = req.body;
    const validatedData = signInSchema.parse({ email, password });

    const user = await prisma?.user?.findFirst({
      where: { email: { equals: email.trim(), mode: "insensitive" } },
    });

    if (!user) {
      return res.status(401).json({
        success: false,
        status: 401,
        code: "INVALID_CREDENTIALS",
        message: "Invalid email or password",
      });
    }

    if (!user.password) {
      return res.status(401).json({
        success: false,
        status: 401,
        code: "PASSWORD_AUTH_NOT_ENABLED",
        message: "This account uses Google sign-in. Continue with Google.",
      });
    }

    const hashedPassword = user.password;
    const checkPassword = await decryptHashedPassowrd(
      validatedData?.password,
      hashedPassword,
    );

    if (!checkPassword) {
      return res.status(401).json({
        success: false,
        status: 401,
        code: "INVALID_CREDENTIALS",
        message: "Invalid email or password",
      });
    }

    if (!user?.emailVerified) {
      return res?.status(403)?.json({
        success: false,
        status: 403,
        code: "EMAIL_NOT_VERIFIED",
        message: "Please verify your email to continue",
      });
    }

    await issueTokens(res, user.id, user.email);

    return res?.status(200)?.json({
      success: true,
      status: 200,
      code: "LOGGED_IN",
      message: "User logged in.",
      data: {
        user_id: user?.id,
        email: user?.email,
      },
    });
  },
);

export const emailVerificationController = asyncHandler(
  async (req: Request, res: Response, next: NextFunction) => {
    const { email, otp } = req.body;

    const user = await prisma.user.findUnique({
      where: { email },
    });

    if (!user) {
      return res.status(400).json({
        success: false,
        status: 404,
        code: "INVALID_VERIFICATION",
        message: "Invalid email.",
      });
    }

    if (user.verificationToken.trim() !== otp.trim()) {
      return res.status(400).json({
        success: false,
        status: 401,
        code: "INVALID_OTP",
        message: "Incorrect verification code.",
      });
    }

    if (!user.tokenExpiry || new Date() > user.tokenExpiry) {
      return res.status(401).json({
        success: false,
        status: 401,
        code: "OTP_EXPIRED",
        message: "Code expired. Please sign up again.",
      });
    }

    await prisma.user.update({
      where: { email },
      data: {
        emailVerified: true,
        verificationToken: null,
        tokenExpiry: null,
      },
    });

    return res.status(200).json({
      success: true,
      status: 200,
      code: "USER_VERIFIED",
      message: "Verification Successfull.",
      data: { verified: true },
    });
  },
);

export const refresh = asyncHandler(
  async (req: Request, res: Response, next: NextFunction) => {
    const refresh_token = req.cookies.refresh_token;

    if (!refresh_token) {
      return res.status(401).json({
        success: false,
        status: 401,
        code: "NO_REFRESH_TOKEN",
        message: "Please login to continue.",
      });
    }

    let userData: JwtPayload;
    try {
      const decoded = jwt.verify(refresh_token, REFRESH_TOKEN_SECRET);
      if (typeof decoded !== "object" || !decoded.user_id || !decoded.email) {
        throw new Error("Invalid refresh token payload");
      }
      userData = decoded;
    } catch {
      res.clearCookie("access_token", cookieOptions(0));
      res.clearCookie("refresh_token", cookieOptions(0));
      return res.status(401).json({
        success: false,
        status: 401,
        code: "INVALID_REFRESH_TOKEN",
        message: "Your session has expired. Please sign in again.",
      });
    }

    const tokenPresent = await prisma.refreshToken.findFirst({
      where: { token: refresh_token, userId: userData?.user_id },
    });

    if (
      !tokenPresent ||
      tokenPresent.token !== refresh_token ||
      tokenPresent.expiresAt <= new Date()
    ) {
      res.clearCookie("access_token", cookieOptions(0));
      res.clearCookie("refresh_token", cookieOptions(0));
      return res.status(401).json({
        success: false,
        status: 401,
        code: "INVALID_REFRESH_TOKEN",
        message: "Your session has expired. Please sign in again.",
      });
    }

    issueAccessToken(res, userData.user_id, userData.email);

    return res.status(200).json({
      success: true,
      status: 200,
      code: "TOKEN_REFRESHED",
      message: "Token refreshed successfully.",
    });
  },
);

export const logout = asyncHandler(async (req: Request, res: Response) => {
  const refresh_token = req.cookies.refresh_token;

  if (refresh_token) {
    await prisma.refreshToken.deleteMany({
      where: { token: refresh_token },
    });
  }

  res.clearCookie("access_token", cookieOptions(0));
  res.clearCookie("refresh_token", cookieOptions(0));

  return res.status(200).json({
    success: true,
    status: 200,
    code: "USER_LOGGED_OUT",
    message: "User logged out successfully.",
  });
});
