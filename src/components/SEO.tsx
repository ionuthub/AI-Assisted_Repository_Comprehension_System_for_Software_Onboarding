import { useEffect } from "react";

interface SEOProps {
    title: string;
    description?: string;
    keywords?: string;
    noIndex?: boolean;
}

const SEO = ({ title, description, keywords, noIndex }: SEOProps) => {
    useEffect(() => {
        document.title = `${title} | Repository Comprehension System`;

        if (description) {
            const metaDescription = document.querySelector('meta[name="description"]');
            if (metaDescription) {
                metaDescription.setAttribute("content", description);
            } else {
                const meta = document.createElement("meta");
                meta.name = "description";
                meta.content = description;
                document.head.appendChild(meta);
            }
        }

        if (keywords) {
            const metaKeywords = document.querySelector('meta[name="keywords"]');
            if (metaKeywords) {
                metaKeywords.setAttribute("content", keywords);
            } else {
                const meta = document.createElement("meta");
                meta.name = "keywords";
                meta.content = keywords;
                document.head.appendChild(meta);
            }
        }

        const robots = document.querySelector('meta[name="robots"]') || document.createElement("meta");
        robots.setAttribute("name", "robots");
        robots.setAttribute("content", noIndex ? "noindex, nofollow" : "index, follow");
        if (!robots.parentNode) {
            document.head.appendChild(robots);
        }
    }, [title, description, keywords, noIndex]);

    return null;
};

export default SEO;
