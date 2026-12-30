/** Footer copy approved in requirements v1.1 U10. The owner's name spelling is pending confirmation. */
export function Footer() {
  const year = new Intl.DateTimeFormat('en-IN', {
    year: 'numeric',
    timeZone: 'Asia/Kolkata',
  }).format(new Date());
  return (
    <footer className="site-footer">
      <p>© {year} Falconova. All rights reserved.</p>
      <p>Developed by Jagadeesh Kakarla.</p>
    </footer>
  );
}
