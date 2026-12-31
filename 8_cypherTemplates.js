/**
 * Cypher query templates for all graph query patterns.
 * Each template uses $param placeholders for safe parameterised queries.
 * The query planner selects the right template based on resolved entities.
 */

const CYPHER_TEMPLATES = {
  // ── Director queries ──
  moviesByDirector: {
    description: "Find all movies directed by a specific director",
    cypher: `
      MATCH (d:Director {name: $directorName})-[:DIRECTED]->(m:Movie)
      OPTIONAL MATCH (m)<-[:ACTED_IN]-(a:Actor)
      OPTIONAL MATCH (m)-[:BELONGS_TO]->(g:Genre)
      RETURN m.title AS title, m.year AS year,
             collect(DISTINCT a.name) AS actors,
             collect(DISTINCT g.name) AS genres
      ORDER BY m.year DESC`,
    params: ["directorName"],
  },

  // ── Actor queries ──
  moviesByActor: {
    description: "Find all movies an actor appeared in",
    cypher: `
      MATCH (a:Actor {name: $actorName})-[:ACTED_IN]->(m:Movie)
      OPTIONAL MATCH (m)<-[:DIRECTED]-(d:Director)
      OPTIONAL MATCH (m)-[:BELONGS_TO]->(g:Genre)
      RETURN m.title AS title, m.year AS year,
             d.name AS director,
             collect(DISTINCT g.name) AS genres
      ORDER BY m.year DESC`,
    params: ["actorName"],
  },

  // ── Genre queries ──
  moviesByGenre: {
    description: "Find all movies in a specific genre",
    cypher: `
      MATCH (m:Movie)-[:BELONGS_TO]->(g:Genre {name: $genreName})
      OPTIONAL MATCH (m)<-[:DIRECTED]-(d:Director)
      OPTIONAL MATCH (m)<-[:ACTED_IN]-(a:Actor)
      RETURN m.title AS title, m.year AS year,
             d.name AS director,
             collect(DISTINCT a.name) AS actors
      ORDER BY m.year DESC
      LIMIT 20`,
    params: ["genreName"],
  },

  // ── Theme queries ──
  moviesByTheme: {
    description: "Find all movies exploring a specific theme",
    cypher: `
      MATCH (m:Movie)-[:EXPLORES]->(t:Theme {name: $themeName})
      OPTIONAL MATCH (m)<-[:DIRECTED]-(d:Director)
      OPTIONAL MATCH (m)-[:BELONGS_TO]->(g:Genre)
      RETURN m.title AS title, m.year AS year,
             d.name AS director,
             collect(DISTINCT g.name) AS genres
      ORDER BY m.year DESC
      LIMIT 20`,
    params: ["themeName"],
  },

  // ── Award queries ──
  moviesByAward: {
    description: "Find movies that won a specific award",
    cypher: `
      MATCH (m:Movie)-[:WON]->(aw:Award)
      WHERE toLower(aw.name) CONTAINS toLower($awardName)
      OPTIONAL MATCH (m)<-[:DIRECTED]-(d:Director)
      RETURN m.title AS title, m.year AS year,
             d.name AS director,
             aw.name AS award, aw.category AS category
      ORDER BY m.year DESC`,
    params: ["awardName"],
  },

  // ── Specific movie details ──
  movieDetails: {
    description: "Get full details for a specific movie",
    cypher: `
      MATCH (m:Movie {title: $movieTitle})
      OPTIONAL MATCH (m)<-[:DIRECTED]-(d:Director)
      OPTIONAL MATCH (m)<-[:ACTED_IN]-(a:Actor)
      OPTIONAL MATCH (m)-[:BELONGS_TO]->(g:Genre)
      OPTIONAL MATCH (m)-[:EXPLORES]->(t:Theme)
      OPTIONAL MATCH (m)-[:WON]->(aw:Award)
      RETURN m.title AS title, m.year AS year,
             d.name AS director,
             collect(DISTINCT a.name) AS actors,
             collect(DISTINCT g.name) AS genres,
             collect(DISTINCT t.name) AS themes,
             collect(DISTINCT aw.name + " (" + aw.category + ")") AS awards`,
    params: ["movieTitle"],
  },

  // ── Relationship queries ──
  actorDirectorRelation: {
    description: "Find movies where an actor and director worked together",
    cypher: `
      MATCH (a:Actor {name: $actorName})-[:ACTED_IN]->(m:Movie)<-[:DIRECTED]-(d:Director {name: $directorName})
      RETURN m.title AS title, m.year AS year
      ORDER BY m.year DESC`,
    params: ["actorName", "directorName"],
  },

  // ── Actor + Genre combo ──
  actorByGenre: {
    description: "Find movies where an actor appeared in a specific genre",
    cypher: `
      MATCH (a:Actor {name: $actorName})-[:ACTED_IN]->(m:Movie)-[:BELONGS_TO]->(g:Genre {name: $genreName})
      OPTIONAL MATCH (m)<-[:DIRECTED]-(d:Director)
      RETURN m.title AS title, m.year AS year, d.name AS director
      ORDER BY m.year DESC`,
    params: ["actorName", "genreName"],
  },

  // ── General fallback ──
  generalSearch: {
    description: "General search across all node types",
    cypher: `
      MATCH (m:Movie)
      WHERE toLower(m.title) CONTAINS toLower($searchTerm)
      OPTIONAL MATCH (m)<-[:DIRECTED]-(d:Director)
      OPTIONAL MATCH (m)<-[:ACTED_IN]-(a:Actor)
      OPTIONAL MATCH (m)-[:BELONGS_TO]->(g:Genre)
      RETURN m.title AS title, m.year AS year,
             d.name AS director,
             collect(DISTINCT a.name) AS actors,
             collect(DISTINCT g.name) AS genres
      ORDER BY m.year DESC
      LIMIT 10`,
    params: ["searchTerm"],
  },
};

export { CYPHER_TEMPLATES };
