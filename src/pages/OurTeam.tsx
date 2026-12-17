import { useEffect, useState } from "react";
import Card from "../components/Card";
import Gallery from "../components/Gallery";
import ImageModal from "../components/ImageModal";
import { type GalleryImage, SUBTEAM_IMAGES } from "../lib/galleryImages";
import { SUBTEAM_META, type SubteamId, type SubteamMeta } from "../lib/team";

interface SubteamDetails {
    title: string;
    description: string;
    images: GalleryImage[];
    githubLink?: boolean;
    techStack: string[];
}

interface Subteam extends SubteamMeta, SubteamDetails {}

const SUBTEAM_DETAILS: Record<SubteamId, SubteamDetails> = {
    software: {
        title: "Software",
        description:
            "The Software Subteam develops the autonomous navigation systems, computer vision algorithms, and control software that enable our boats to sail and navigate independently. We work with Python, C++, ROS (Robot Operating System), Gazebo, YOLO, and Docker to create an intelligent autopilot software package. We also develop custom groundstation software to control and monitor our boats from the shore, and we maintain and work on the codebase for our website. We are looking for competent full-stack software engineers who are interested in working on autonomous systems! If you would like to check out some of our code, most of it is open source and is available on our GitHub.",
        images: SUBTEAM_IMAGES.software,
        githubLink: true,
        techStack: ["Python", "C++", "ROS", "Gazebo", "YOLO", "Docker", "Computer Vision", "Linux", "GitHub Actions"],
    },
    electronics: {
        title: "Electronics",
        description:
            "The Electronics Subteam develops the infrastructure to bridge the barrier between software algorithms and the real-world constraints of our boats. We design and manufacture custom PCBs, collect data from sensors and actuators, and develop low-level firmware to interface with motors, pumps, and other electromechanical systems. Our workflow includes PCB design in KiCAD, electronics simulations in LTSpice, embedded programming in C++, and prototype development using tools like oscilloscopes and logic analyzers. We are building the nervous system of the boat, its veins and tendons. If you're into electronics, embedded systems, or just like to solder, we will happily welcome you to our team!",
        images: SUBTEAM_IMAGES.electronics,
        techStack: ["KiCAD", "LTSpice", "C++", "Embedded Systems", "PCB Design"],
    },
    mechanical: {
        title: "Mechanical",
        description:
            "The Mechanical Subteam designs, builds, and optimizes the physical structure and propulsion systems of our vessels. We focus on the performance, durability, and maneuverability of the hull, rigging, and mechanical subsystems. Using Orca3D, Fusion 360, SailCad, and principles of airfoil and hydrodynamic theory, we design and optimize hull shapes and wingsails for speed, stability, and control. Our workflow includes CAD modeling, finite element analysis, material selection, fiberglass layups, structural repairs, weight distribution planning, and hands-on fabrication (utilizing 3D printing, CNC machining, laser cutting, and sail patterning/sewing). By transforming ideas into watertight systems, we serve as the physical backbone of the boat. Whether you're interested in naval architecture, aerodynamics, mechanical design, turning wrenches, or making hardware that just works, there's a place for you on our team!",
        images: SUBTEAM_IMAGES.mechanical,
        techStack: ["Orca3D", "Fusion 360", "SailCad", "FEA", "Fiberglass", "3D Printing", "CNC"],
    },
    business: {
        title: "Business",
        description:
            "The Business subteam handles team outreach, sponsorship acquisition, budget management, and public relations. This team maintains relationships with sponsors, creates promotional materials, and manages team finances.",
        images: SUBTEAM_IMAGES.business,
        techStack: ["Sponsorship", "Budgeting", "PR", "Marketing"],
    },
};

const SUBTEAMS: Subteam[] = SUBTEAM_META.map((meta) => ({
    ...meta,
    ...SUBTEAM_DETAILS[meta.id],
}));

interface DescriptionProps {
    text: string;
    githubLink?: boolean;
}

function Description({ text, githubLink }: DescriptionProps) {
    if (!githubLink) return <p className="subteam-description">{text}</p>;

    const parts = text.split("GitHub.");
    return (
        <p className="subteam-description">
            {parts[0]}
            <a
                href="https://github.com/autoboat-vt"
                target="_blank"
                rel="noopener noreferrer"
                className="text-fontcolor underline decoration-current"
            >
                GitHub<span className="sr-only"> (opens in a new tab)</span>
            </a>
            {parts.length > 1 ? `.${parts.slice(1).join("")}` : ""}
        </p>
    );
}

export default function OurTeam() {
    const [modalImage, setModalImage] = useState<GalleryImage | null>(null);
    useEffect(() => {
        document.body.classList.add("page-ourteam");
        return () => document.body.classList.remove("page-ourteam");
    }, []);

    return (
        <div className="page-ourteam">
            {/* sr-only: the visible headings are the per-subteam h2s, so the
                document outline started at level 2. Kept outside the grid
                below so it cannot affect the card spacing. */}
            <h1 className="sr-only">Meet the Team</h1>
            <div id="subteams-section" className="section mx-auto grid max-w-275 gap-4 px-4 pt-10 pb-12">
                {SUBTEAMS.map((subteam, i) => (
                    <div key={subteam.id} className="contents">
                        <div
                            id={subteam.id}
                            className={`fleet-section-title mx-auto flex w-[min(1100px,90%)] flex-col items-center gap-3${i > 0 ? " mt-10" : ""}`}
                        >
                            <div className="flex w-full items-center gap-4">
                                <span className="h-px flex-1 bg-black/10 dark:bg-white/15" aria-hidden="true" />
                                <h2 className="m-0! font-heading text-[clamp(20px,3vw,32px)] font-extrabold">
                                    <span
                                        className={`subteam-badge__dot subteam-badge__dot--${subteam.dot} mr-3 inline-block h-3 w-3 rounded-full align-middle`}
                                        aria-hidden="true"
                                    ></span>
                                    {subteam.title}
                                </h2>
                                <span className="h-px flex-1 bg-black/10 dark:bg-white/15" aria-hidden="true" />
                            </div>
                        </div>
                        <Card className={`subteam-card subteam-card--${subteam.dot} my-2! border-l-4! p-8!`}>
                            <Description text={subteam.description} githubLink={subteam.githubLink} />
                            {subteam.techStack.length > 0 && (
                                <div className="mt-4 flex flex-wrap gap-2">
                                    {subteam.techStack.map((tech) => (
                                        <span
                                            key={tech}
                                            className="rounded-full border border-black/8 bg-black/5 px-3 py-1 font-mono text-[0.75rem] font-medium text-fontcolor/80 dark:border-white/10 dark:bg-white/8"
                                        >
                                            {tech}
                                        </span>
                                    ))}
                                </div>
                            )}
                            {subteam.images.length > 0 && (
                                <Gallery
                                    images={subteam.images}
                                    ariaLabel={`${subteam.title} gallery`}
                                    onImageClick={(img) => setModalImage(img)}
                                />
                            )}
                        </Card>
                    </div>
                ))}
            </div>

            <ImageModal
                src={modalImage?.src}
                alt={modalImage?.alt}
                caption={modalImage?.caption}
                onClose={() => setModalImage(null)}
            />
        </div>
    );
}
