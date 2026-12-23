import { createCipheriv, createDecipheriv, randomBytes } from "crypto";

/**
 * 开发环境的兜底密钥。它写在源码里，任何能看到仓库的人都知道它，
 * 所以生产环境不允许落到这个值上（见 resolveSecretKey）。
 */
const DEV_FALLBACK_KEY = "default-32-byte-key-for-dev-0000";

/**
 * 按顺序读取环境变量，返回第一个非空值（原样使用，不去空白）；全都没配时：
 * - 开发、测试环境返回兜底密钥，本地不配环境变量也能跑；
 * - 生产环境（NODE_ENV=production）模块加载就抛错。
 *
 * next build 期间（NEXT_PHASE=phase-production-build）不抛：构建会以 production 身份加载模块，
 * 而密钥不应该带进构建环境。构建出来的服务启动后照常抛错。
 *
 * 密钥已经用来加密库里的数据。环境变量必须设成该环境一直在用的那个值；换成别的值以后，
 * 旧的密文解不开，手机号哈希也对不上。
 */
export function resolveSecretKey(
  envNames: readonly string[],
  purpose: string,
): string {
  for (const name of envNames) {
    const value = process.env[name];
    if (value) return value;
  }

  const isProduction = process.env.NODE_ENV === "production";
  const isNextBuild = process.env.NEXT_PHASE === "phase-production-build";
  if (isProduction && !isNextBuild) {
    throw new Error(
      `生产环境缺少环境变量 ${envNames.join(" 或 ")}：${purpose}。该环境已经用它加密过数据时，必须沿用原来的值。`,
    );
  }
  return DEV_FALLBACK_KEY;
}

const ENCRYPTION_KEY = resolveSecretKey(
  ["PLUGIN_ENCRYPTION_KEY"],
  "它用来加解密技能 / MCP 连接配置里的认证密钥和手机号，至少 32 个字符",
);
const ALGORITHM = "aes-256-cbc";

export function encrypt(text: string): string {
  const iv = randomBytes(16);
  const cipher = createCipheriv(
    ALGORITHM,
    Buffer.from(ENCRYPTION_KEY, "utf8").subarray(0, 32),
    iv
  );
  let encrypted = cipher.update(text, "utf8", "hex");
  encrypted += cipher.final("hex");
  return iv.toString("hex") + ":" + encrypted;
}

export function decrypt(encryptedText: string): string {
  const [ivHex, encrypted] = encryptedText.split(":");
  if (!ivHex || !encrypted) return encryptedText; // 未加密的旧数据兼容
  try {
    const iv = Buffer.from(ivHex, "hex");
    const decipher = createDecipheriv(
      ALGORITHM,
      Buffer.from(ENCRYPTION_KEY, "utf8").subarray(0, 32),
      iv
    );
    let decrypted = decipher.update(encrypted, "hex", "utf8");
    decrypted += decipher.final("utf8");
    return decrypted;
  } catch {
    return encryptedText; // 解密失败返回原文（旧数据兼容）
  }
}
