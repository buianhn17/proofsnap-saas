// Sprint 4 — custom branding của nhiếp ảnh gia trên Client Portal (cột brand_* của photographers).
const pool = require("../config/db");

const TEXT_COLUMNS = `
  brand_name, brand_accent_color, brand_website, brand_contact_phone, brand_welcome_message,
  brand_hide_platform, brand_updated_at, (brand_logo IS NOT NULL) AS has_logo
`;

async function getBranding(photographerId) {
  const result = await pool.query(
    `SELECT display_name, ${TEXT_COLUMNS} FROM photographers WHERE id = $1`,
    [photographerId]
  );
  return result.rows[0] || null;
}

const FIELDS = {
  brandName: "brand_name",
  accentColor: "brand_accent_color",
  website: "brand_website",
  contactPhone: "brand_contact_phone",
  welcomeMessage: "brand_welcome_message",
  hidePlatform: "brand_hide_platform",
};

async function updateBranding(photographerId, fields) {
  const entries = Object.entries(fields).filter(([key, value]) => FIELDS[key] && value !== undefined);
  if (entries.length > 0) {
    const assignments = entries.map(([key], index) => `${FIELDS[key]} = $${index + 2}`);
    await pool.query(
      `UPDATE photographers SET ${assignments.join(", ")}, brand_updated_at = now() WHERE id = $1`,
      [photographerId, ...entries.map(([, value]) => value)]
    );
  }
  return getBranding(photographerId);
}

async function setLogo(photographerId, buffer, mime) {
  await pool.query(
    "UPDATE photographers SET brand_logo = $2, brand_logo_mime = $3, brand_updated_at = now() WHERE id = $1",
    [photographerId, buffer, mime]
  );
}

async function getLogo(photographerId) {
  const result = await pool.query(
    "SELECT brand_logo, brand_logo_mime, brand_updated_at FROM photographers WHERE id = $1 AND brand_logo IS NOT NULL",
    [photographerId]
  );
  return result.rows[0] || null;
}

module.exports = { getBranding, updateBranding, setLogo, getLogo };
