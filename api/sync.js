module.exports = (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  return res.status(410).json({ ok: false, error: 'Use the Supabase data API.' });
};
