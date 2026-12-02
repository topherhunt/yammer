import { StaticPage } from "./static-page";

const linkClass = "text-sky-600 hover:underline dark:text-sky-400";

export function AboutPage() {
  return (
    <StaticPage title="About Yammer">
      <p>
        Yammer is for people with limited mobility. It's a fully featured text editor, article and blog writer, and research companion that runs entirely on your voice, with AI doing the work: say what you want, and Yammer drafts, edits, finds your documents, and researches the web for you.
      </p>
      <p>A mouse and keyboard work too, but you never need them.</p>
      <p>
        Yammer is open source. The code is on{" "}
        <a href="https://github.com/topherhunt/yammer" className={`qa-about-github ${linkClass}`}>
          GitHub
        </a>
        .
      </p>
      <p>
        Made with 💙 by{" "}
        <a href="https://topherhunt.com" className={`qa-about-author ${linkClass}`}>
          Topher Hunt
        </a>
      </p>
    </StaticPage>
  );
}
